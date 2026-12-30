import { CORE_BLOCK_PARSED } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import { CORE_CHAIN_EVENTS } from "../../src/backbone/core-chain-events/core-chain-events.js";
import { CORE_LEDGER_STATE } from "../../src/backbone/core-ledger-state/core-ledger-state.js";
import { CORE_TX_RESULTS } from "../../src/backbone/core-tx-results/core-tx-results.js";
import { mnsvSpecVersion } from "../../src/ledger/version-table.js";
import type { LedgerHost } from "../../src/ledger/worker/host.js";
import { resetHeightOf } from "../../src/ledger/worker/reset-heights.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import type { TapeRecord } from "../../tools/tape/index.js";
import type { FoundTape } from "../tape/real/real-tapes.js";

/**
 * A ledger process stopped and started again on a tape: the core modules of the ledger, the devnet tape's `core`
 * settings, the records a restart at a cursor needs, and a ledger worker that reports its loads. Imports nothing of
 * Vitest, so that a worker process (`ledger-restart.worker.ts`) builds the same.
 *
 * A tape replays to a client what was recorded, answering calls by method and params.
 *
 * A process that syncs from a tape's first block asks what the recording asked. One restarted at cursor c also asks:
 * - the header of c, for startup's cursor-hash check;
 * - the runtime version and the runtime metadata at c's hash, the parent of the first block it decodes (a new
 *   process's metadata cache confirms its first block's runtime: `src/ledger/metadata.ts`). A recorded tape holds the
 *   version at every block and the metadata once per runtime; a synthetic one holds both once per runtime only. When c
 *   is no reset height, the first block it decodes is the one after the last reset height before c, whose blocks up to
 *   c it applies again (`../../src/backbone/core-ledger-state/replay.ts`), so it asks at that height's hash.
 *
 * {@link restartAt} adds them, for the recorded tapes as for the synthetic ones. The metadata record is copied from the
 * one of the runtime that c's state has, since a runtime's metadata is the same bytes at every one of its blocks. That
 * runtime is the tape's `state_getRuntimeVersion` answer at c when it has one, else the `spec_version` of c's own `MNSV`
 * digest (a synthetic tape, whose blocks are not upgrade blocks).
 */

/** The ledger's core modules as the build enables them (`core-ledger-state` and what it requires). */
export const LEDGER_CORE: readonly ModuleDeclaration[] = Object.freeze([CORE_CHAIN_EVENTS, CORE_BLOCK_PARSED, CORE_TX_RESULTS, CORE_LEDGER_STATE]);

/**
 * The devnet's `core` settings: a custom network, its genesis from the manifest, its table v8 then v9 as its node
 * (2.1.0-rc.4, runtime 2_001_000) built it, `v9-rc5`.
 */
export const devnetSettings = (found: FoundTape): Readonly<Record<string, unknown>> => ({
  network: "custom",
  genesisHash: (found.tape.notes as { readonly genesis: { readonly hash: string } }).genesis.hash,
  ledgerTable: {
    rows: [
      { specVersionMin: 1_000_000, specVersionMax: 1_999_999, ledger: "v8" },
      { specVersionMin: 2_000_000, specVersionMax: 2_999_999, ledger: "v9-rc5" },
    ],
  },
});

type Call = Extract<TapeRecord, { readonly method: string; readonly result: unknown }>;

const isCall = (record: TapeRecord): record is Call => "method" in record && "result" in record && !("subscribe" in record);
const firstParam = (record: Call): unknown => (record.params as readonly unknown[] | undefined)?.[0];

/** The hash `records` answer for height `height` (`chain_getBlockHash`), as `0x` hex. */
export function hashAt(records: readonly TapeRecord[], height: bigint): string {
  const record = records.find((r) => isCall(r) && r.method === "chain_getBlockHash" && firstParam(r) === Number(height));
  if (record === undefined) throw new Error(`the tape holds no block hash for ${height}`);
  return (record as Call).result as string;
}

/** The header `records` answer for `hash`: `chain_getHeader`'s, or a block's own header in `chain_getBlock`. */
function headerOf(records: readonly TapeRecord[], hash: string): unknown {
  const header = records.find((r) => isCall(r) && r.method === "chain_getHeader" && firstParam(r) === hash);
  if (header !== undefined) return (header as Call).result;
  const block = records.find((r) => isCall(r) && r.method === "chain_getBlock" && firstParam(r) === hash);
  if (block === undefined) throw new Error(`the tape holds neither the header nor the block ${hash}`);
  return ((block as Call).result as { readonly block: { readonly header: unknown } }).block.header;
}

/**
 * `records` with the finalized head at `height`: `chain_getFinalizedHead` answers its hash and `chain_getHeader` its
 * header, so that a process syncs to `height` and follows there (the first run of a restart test).
 */
export function cappedAt(records: readonly TapeRecord[], height: bigint): TapeRecord[] {
  const hash = hashAt(records, height);
  const capped = records.map((record) =>
    isCall(record) && record.method === "chain_getFinalizedHead" ? { ...record, result: hash } : record,
  );
  return [...capped, { method: "chain_getHeader", params: [hash], result: headerOf(records, hash) as never }];
}

/** The `spec_version` of the `MNSV` digest of the block `hash` on the tape. */
function mnsvAt(records: readonly TapeRecord[], hash: string): number {
  const header = headerOf(records, hash) as { readonly number: string; readonly digest: { readonly logs: readonly string[] } };
  const bytes = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text.slice(2), "hex"));
  return mnsvSpecVersion({ height: BigInt(header.number), hash: bytes(hash), digest: header.digest.logs.map(bytes) });
}

/**
 * The runtime the state at `hash` has (see the module comment): `state_getRuntimeVersion`'s answer there, or the
 * block's own `MNSV` version; and the tape's runtime version record to copy for it, as `state_getRuntimeVersion`
 * answers.
 */
function runtimeAt(records: readonly TapeRecord[], hash: string): { readonly specVersion: number; readonly record: Call | undefined } {
  const calls = records.filter(isCall);
  const recorded = calls.find((r) => r.method === "state_getRuntimeVersion" && firstParam(r) === hash);
  if (recorded !== undefined) return { specVersion: (recorded.result as { readonly specVersion: number }).specVersion, record: recorded };
  const specVersion = mnsvAt(records, hash);
  const like = calls.find((r) => r.method === "state_getRuntimeVersion" && (r.result as { readonly specVersion?: number }).specVersion === specVersion);
  return { specVersion, record: like };
}

/**
 * The `state_getMetadata` record for `hash`, copied from the tape's record of the runtime the state at `hash` has
 * (see the module comment).
 */
export function metadataRecordAt(records: readonly TapeRecord[], hash: string): TapeRecord {
  const calls = records.filter(isCall);
  const wanted = runtimeAt(records, hash).specVersion;
  const versionAt = (at: unknown): number | undefined =>
    (calls.find((r) => r.method === "state_getRuntimeVersion" && firstParam(r) === at)?.result as { readonly specVersion?: number } | undefined)
      ?.specVersion;
  const source = calls.find((r) => r.method === "state_getMetadata" && versionAt(firstParam(r)) === wanted);
  if (source === undefined) throw new Error(`the tape holds no metadata of runtime ${wanted}`);
  return { method: "state_getMetadata", params: [hash], result: source.result as never };
}

/** The `state_getRuntimeVersion` record for `hash` (see the module comment), copied from one of the same runtime. */
function runtimeRecordAt(records: readonly TapeRecord[], hash: string): TapeRecord {
  const { specVersion, record } = runtimeAt(records, hash);
  if (record === undefined) throw new Error(`the tape holds no runtime version answer of runtime ${specVersion}`);
  return { method: "state_getRuntimeVersion", params: [hash], result: record.result as never };
}

/**
 * `records` for a process restarted at cursor `cursor` (see the module comment): the header, the runtime version and the
 * metadata of `cursor` and of the last reset height before it added.
 */
export function restartAt(records: readonly TapeRecord[], cursor: bigint): TapeRecord[] {
  return [...new Set([resetHeightOf(cursor), cursor])].reduce<TapeRecord[]>(parentAt, [...records]);
}

/** `records` with what a new process asks at the parent `height` of the first block it decodes. */
function parentAt(records: readonly TapeRecord[], height: bigint): TapeRecord[] {
  const hash = hashAt(records, height);
  const has = (method: string): boolean => records.some((r) => isCall(r) && r.method === method && firstParam(r) === hash);
  return [
    ...records,
    ...(has("chain_getHeader") ? [] : [{ method: "chain_getHeader", params: [hash], result: headerOf(records, hash) as never }]),
    ...(has("state_getRuntimeVersion") ? [] : [runtimeRecordAt(records, hash)]),
    ...(has("state_getMetadata") ? [] : [metadataRecordAt(records, hash)]),
  ];
}

/** A load the ledger worker answered (`LedgerHost.load`): what it was asked, the root it gave, whether it read the store. */
export interface SeenLoad {
  readonly height: bigint;
  readonly stateKey: Uint8Array;
  readonly stateRoot: Uint8Array;
  readonly loaded: boolean;
}

/**
 * `host`, its every `load` recorded in `seen` (the other calls passed through as they are); with `held`, also each `hold`
 * of a state the worker held, so that `seen` has every state an `on-compute` had the worker hold.
 */
export function recordingLoads(host: LedgerHost, seen: SeenLoad[], held = false): LedgerHost {
  return {
    useDatabase: (database) => host.useDatabase(database),
    lend: (read) => host.lend(read),
    parse: (ledger, block, transactions) => host.parse(ledger, block, transactions),
    genesisRoot: (ledger, bytes) => host.genesisRoot(ledger, bytes),
    genesis: (input, read) => host.genesis(input, read),
    apply: (input, read) => host.apply(input, read),
    commit: (block) => host.commit(block),
    release: (drop) => host.release(drop),
    written: (block) => host.written(block),
    committed: (block) => host.committed(block),
    rolledBack: (block) => host.rolledBack(block),
    async hold(input, read) {
      const result = await host.hold(input, read);
      if (held && result !== null) seen.push({ height: input.height, stateKey: input.stateKey, stateRoot: result.stateRoot, loaded: result.loaded });
      return result;
    },
    async load(input, read) {
      const result = await host.load(input, read);
      seen.push({ height: input.height, stateKey: input.stateKey, stateRoot: result.stateRoot, loaded: result.loaded });
      return result;
    },
    retained: (input, read) => host.retained(input, read),
    evict: (keys) => host.evict(keys),
    tasks: (input, read) => host.tasks(input, read),
    probe: () => host.probe(),
    restart: () => host.restart(),
    get restarts() {
      return host.restarts;
    },
    activity: () => host.activity(),
    bridge: () => host.bridge(),
    get failure() {
      return host.failure;
    },
    close: () => host.close(),
  };
}
