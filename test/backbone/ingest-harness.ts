import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { AdminStarter } from "../../src/admin/server.js";
import { type BodyExtrinsic, NodeBlockSource, nodeSourceOf } from "../../src/backbone/core-block-fetch/index.js";
import type { LedgerHost } from "../../src/ledger/worker/host.js";
import type { RuntimeMetadataEntry } from "../../src/ledger/metadata.js";
import type { BlockHeader, ModuleDeclaration } from "../../src/modules/declaration.js";
import type { NodeClient, NodeClientOptions } from "../../src/node/client.js";
import type { FinalizedLoop, LoopInput } from "../../src/runner/loop.js";
import type { ProcessHandle, SourceShared } from "../../src/runner/process.js";
import { type TapeRecord, TapeNode } from "../../tools/tape/index.js";
import type { ProcessDatabase } from "../runner/process-backends.js";
import { core, entryOf, startProcess } from "../runner/process-build.js";
import { chainDeclarations } from "./chain-build.js";
import { hex } from "./fetch-fixtures.js";

/**
 * Runs the real process over the node source against a tape node. It calls `startProcess` with UmbraDB's backbone and a
 * watching module, and sets the `core` entry's `node` to the tape node's URL. The backbone is:
 * - `core-chain`;
 * - the real `core-block-fetch` and its node source (`nodeSourceOf`, what `umbradb run` passes);
 * - `core-block-commit`;
 * - `core-digest`.
 *
 * It imports nothing of Vitest, so that a worker process (`ingest-crash.worker.ts`) runs the same build.
 */

/** What the watching module saw, in order. */
export interface Watched {
  /** `on-best-block` and `on-rollback`, as `best 101 <hash>`, `rollback 101 <hash>,102 <hash>`. */
  readonly queue: string[];
  /** Each `on-rollback`'s blocks. */
  readonly rollbacks: (readonly BlockHeader[])[];
  /** `on-parse` at each height: the body's calls, the metadata's spec version, and the block's hash. */
  readonly parsed: { readonly height: bigint; readonly hash: string; readonly specVersion: number; readonly calls: string[] }[];
  /** `on-db-write` heights, in order. */
  readonly written: bigint[];
  /** `on-finalized` heads, in order. */
  readonly finalized: bigint[];
}

export function watched(): Watched {
  return { queue: [], rollbacks: [], parsed: [], written: [], finalized: [] };
}

const short = (hash: Uint8Array): string => hex(hash).slice(0, 10);

/** The watching module `watch` (see the module comment): requires `block-body` and `runtime-metadata`. */
export function watcher(seen: Watched): ModuleDeclaration {
  return {
    id: "watch",
    version: "1.0.0",
    requires: ["block-header", "block-body", "runtime-metadata"],
    provides: [{ name: "watch-rows", lifetimes: ["table"], table: { schema: "watch", tables: ["rows"], kind: "append-only" } }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [{ id: "001", sql: "CREATE TABLE watch.rows (height bigint PRIMARY KEY, hash bytea NOT NULL)" }],
    points: {
      async "on-best-block"(_p, header) {
        seen.queue.push(`best ${header.height} ${short(header.hash)}`);
      },
      async "on-rollback"(_p, dropped) {
        seen.rollbacks.push(dropped);
        seen.queue.push(`rollback ${dropped.map((block) => `${block.height} ${short(block.hash)}`).join(",")}`);
      },
      async "on-finalized"(_p, head) {
        seen.finalized.push(head.height);
      },
      async "on-parse"(_p, b) {
        const body = b.items.get("block-body") as { readonly extrinsics: readonly BodyExtrinsic[] };
        const metadata = b.items.get("runtime-metadata") as RuntimeMetadataEntry;
        seen.parsed.push({
          height: b.height,
          hash: hex(b.hash),
          specVersion: metadata.specVersion,
          calls: body.extrinsics.map((e) => (e.call === null ? "signed" : `${e.call.pallet}.${e.call.call}`)),
        });
      },
      async "on-db-write"(_p, b, w) {
        seen.written.push(b.height);
        await w.execute("INSERT INTO watch.rows (height, hash) VALUES ($1, $2)", [b.height, b.hash]);
      },
    },
  };
}

/** A call record a test module makes after a commit (`fenceAt`): the notifications after it wait for it. */
export const FENCE: TapeRecord = { method: "chain_getBlockHash", params: [999_999], result: hex(new Uint8Array(32).fill(9)) };

/** A module whose `on-after-db-write` at `height` makes the {@link FENCE} call through the `node-client` item. */
export function fenceAt(height: bigint): ModuleDeclaration {
  return {
    id: "fence",
    version: "1.0.0",
    requires: ["node-client", "block-header"],
    provides: [{ name: "fence-rows", lifetimes: ["table"], table: { schema: "fence", tables: ["rows"], kind: "append-only" } }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [{ id: "001", sql: "CREATE TABLE fence.rows (height bigint PRIMARY KEY)" }],
    points: {
      async "on-after-db-write"(p, b) {
        if (b.height === height) await (p.items.get("node-client") as NodeClient).blockHash(999_999n);
      },
    },
  };
}

/**
 * A module whose `on-compute` waits `ms` at every height (no database work), so that the loop is slower than the
 * prefetch and a window is reached on every backend (on PGlite the engine's work otherwise holds the event loop the tape
 * node shares, and the prefetch does not get far ahead).
 */
export function slow(ms: number): ModuleDeclaration {
  return {
    id: "slow",
    version: "1.0.0",
    requires: ["block-header"],
    provides: [{ name: "slow-rows", lifetimes: ["table"], table: { schema: "slow", tables: ["rows"], kind: "append-only" } }],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [{ id: "001", sql: "CREATE TABLE slow.rows (height bigint PRIMARY KEY)" }],
    points: {
      async "on-compute"() {
        await sleep(ms);
      },
    },
  };
}

/** A node source class: the real one, or a negative control's. */
export type SourceClass = typeof NodeBlockSource;

/** What {@link ingest} takes. */
export interface IngestOptions {
  /** S. */
  readonly start: bigint;
  /** More `core` settings (`prefetchWindow`, `tipCap`, …). */
  readonly settings?: Readonly<Record<string, unknown>>;
  /** The core's stop: the last height processed (for example a recorded tape's range end). */
  readonly stop?: bigint;
  /**
   * Later revisions of the `core` entry (for example `retainStates` and `sweep` changes): each from its `start`, with
   * the first revision's settings and its own on top.
   */
  readonly revisions?: readonly { readonly start: bigint; readonly settings: Readonly<Record<string, unknown>> }[];
  /** The node source's class (a negative control's), or a factory wrapping the process's client (an instrument). */
  readonly Source?: SourceClass;
  readonly client?: (client: NodeClient) => NodeClient;
  /** Makes the process's node client (`EngineInput.nodeClient`: a clock of the test's own); the process's own unless given. */
  readonly nodeClient?: (options: NodeClientOptions) => NodeClient;
  /** More user modules. */
  readonly user?: readonly ModuleDeclaration[];
  /** Core modules of the build, each enabled from S unless {@link startOf} says otherwise. */
  readonly core?: readonly ModuleDeclaration[];
  /** A `core-block-commit` in place of the real one (one built with its checking option, or wrapped by an instrument). */
  readonly commit?: ModuleDeclaration;
  /** The start of each core or user module's entry (for example to test the mid-chain refusal); S unless given. */
  readonly startOf?: (id: string) => number;
  /** The stop of each core or user module's entry (for example the handoff of `contract-logs`); none unless given. */
  readonly stopOf?: (id: string) => number | undefined;
  /** The settings of each user module's entry; none unless given. */
  readonly configOf?: (id: string) => Readonly<Record<string, unknown>>;
  /** The process's ledger worker (a test package's, a negative control's); `startLedgerWorker` unless given. */
  readonly ledgerWorker?: () => LedgerHost;
  /** The process's finalized loop (one reporting named points, a negative control's); the runner's unless given. */
  readonly loop?: new (input: LoopInput) => FinalizedLoop;
  /** The admin listener, as the engine's `adminListener` port takes it; none unless given. */
  readonly admin?: AdminStarter;
}

/** A process over a tape node. */
export interface Ingest {
  readonly handle: ProcessHandle;
  readonly node: TapeNode;
  readonly seen: Watched;
  readonly lines: string[];
  /** Stops the process, then the tape node. */
  close(): Promise<void>;
}

/**
 * The genesis hash `records` answer, as `0x` hex; undefined when the tape has none. It is the result of
 * `chain_getBlockHash [0]`, which `core-chain`'s startup check asks.
 */
export function genesisOf(records: readonly TapeRecord[]): string | undefined {
  const record = records.find(
    (r) => "method" in r && r.method === "chain_getBlockHash" && Array.isArray(r.params) && r.params[0] === 0 && "result" in r,
  );
  return record === undefined ? undefined : ((record as { readonly result: unknown }).result as string);
}

/** Starts the process on `db` from S over a tape node serving `records` (see the module comment). */
export async function ingest(db: ProcessDatabase, records: readonly TapeRecord[], options: IngestOptions): Promise<Ingest> {
  const node = await TapeNode.start({ records });
  const seen = watched();
  const user = [watcher(seen), ...(options.user ?? [])];
  // The tests' custom network has the tape's genesis, since the node's genesis must be the configured network's.
  const network = options.settings?.network;
  const genesisHash = genesisOf(records);
  const genesis = (network === undefined || network === "custom") && genesisHash !== undefined ? { genesisHash } : {};
  const extra = { node: node.url, ...genesis, ...options.settings };
  const entries = [
    core(db.setting, Number(options.start), {
      extra,
      ...(options.stop === undefined ? {} : { stop: Number(options.stop) }),
    }),
    ...(options.revisions ?? []).map((revision) => core(db.setting, Number(revision.start), { extra: { ...extra, ...revision.settings } })),
    ...(options.core ?? []).map((module) =>
      entryOf(module, options.startOf?.(module.id) ?? Number(options.start), {}, options.stopOf?.(module.id)),
    ),
    ...user.map((module) =>
      entryOf(module, options.startOf?.(module.id) ?? Number(options.start), options.configOf?.(module.id) ?? {}, options.stopOf?.(module.id)),
    ),
  ];
  const lines: string[] = [];
  const Source = options.Source ?? NodeBlockSource;
  const handle = startProcess({
    declarations: chainDeclarations(user, { core: options.core ?? [], ...(options.commit === undefined ? {} : { commit: options.commit }) }),
    config: { data: { entries } },
    source: (entry, shared: SourceShared) => {
      if (Source === NodeBlockSource && options.client === undefined) return nodeSourceOf(entry, shared);
      const settings = entry.settings as { readonly prefetchWindow: number; readonly tipCap: number };
      const client = options.client === undefined ? (shared.nodeClient as NodeClient) : options.client(shared.nodeClient as NodeClient);
      return new Source({ client, prefetchWindow: settings.prefetchWindow, tipCap: settings.tipCap });
    },
    log: (line) => lines.push(line),
    ...(options.ledgerWorker === undefined ? {} : { ledgerWorker: options.ledgerWorker }),
    ...(options.loop === undefined ? {} : { loop: options.loop }),
    ...(options.admin === undefined ? {} : { adminListener: options.admin }),
    ...(options.nodeClient === undefined ? {} : { nodeClient: options.nodeClient }),
  });
  return {
    handle,
    node,
    seen,
    lines,
    async close() {
      try {
        await handle.stop();
      } finally {
        await node.close();
      }
    },
  };
}

/** How long a process may take to reach a state on a loaded machine. */
export const PATIENCE_MS = 240_000;

/** Waits until `check` holds — failing early with the process's end when it ended — or fails after `patience`. */
export async function until(
  run: Ingest,
  check: () => boolean,
  what: string,
  patience: number = PATIENCE_MS,
): Promise<void> {
  const deadline = Date.now() + patience;
  while (!check()) {
    const status = run.handle.status();
    if (status.ended !== null && !check()) {
      throw new Error(`the process ended before ${what}: ${JSON.stringify(status, bigintText)}; log ${run.lines.join(" | ")}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}: ${JSON.stringify(status, bigintText)}; log ${run.lines.join(" | ")}`);
    }
    await sleep(10);
  }
}

/** Waits until the process's cursor is `height`. */
export function committed(run: Ingest, height: bigint, patience?: number): Promise<void> {
  return until(run, () => run.handle.status().cursor === height, `the cursor at ${height}`, patience);
}

/** Waits until the process halted (or ended otherwise). */
export function halted(run: Ingest): Promise<void> {
  return until(run, () => run.handle.status().state === "halted", "a halt");
}

/** A JSON replacer writing bigints as text. */
export const bigintText = (_key: string, value: unknown): unknown => (typeof value === "bigint" ? `${value}` : value);
