import { z } from "zod";

import { nodeSourceOf } from "../../../src/backbone/core-block-fetch/index.js";
import { CORE_LEDGER_PARAMETERS } from "../../../src/backbone/core-ledger-parameters/core-ledger-parameters.js";
import { EVENTS_TABLE } from "../../../src/backbone/core-ledger-state/sql.js";
import { shieldedRegistryOf } from "../../../src/features/mod-shielded/mod-shielded.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import type { RecordSource } from "../../../src/private-sync/tables/follow/index.js";
import type { BuilderBlock, BuilderStart, RowRead, SubmoduleBuilder } from "../../../src/private-sync/tables/module/index.js";
import type { ProcessHandle } from "../../../src/runner/process.js";
import { type TapeRecord, TapeNode } from "../../../tools/tape/index.js";
import { genesisOf } from "../../backbone/ingest-harness.js";
import { LEDGER_CORE } from "../../backbone/ledger-restart.js";
import { chainDeclarations } from "../../backbone/chain-build.js";
import type { ProcessDatabase } from "../../runner/process-backends.js";
import { core, entryOf, startProcess } from "../../runner/process-build.js";

/**
 * `mod-shielded` and its submodules in the process over a tape from genesis (the fixture chain, a recorded tape):
 * `core-ledger-state` applies its blocks and stores the outputs the submodules read, `core-ledger-parameters` gives
 * `globalTtl`. The routes are reached through the process's own `fetch`, without a listener.
 */

/** The core modules a shielded sync needs: the ledger's, and the parameters'. */
export const SHIELDED_CORE: readonly ModuleDeclaration[] = Object.freeze([...LEDGER_CORE, CORE_LEDGER_PARAMETERS]);

/** A process over a tape. */
export interface ChainRun {
  readonly handle: ProcessHandle;
  readonly lines: string[];
  /** A request to the module API, by path. */
  get(path: string, init?: RequestInit): Promise<{ readonly status: number; readonly bytes: Uint8Array; readonly json: any; readonly headers: Headers }>;
  close(): Promise<void>;
}

/** Starts the process on `db` from 0 over `records`; `config` gives each user module's settings by id. */
export async function startChain(
  db: ProcessDatabase,
  records: readonly TapeRecord[],
  user: readonly ModuleDeclaration[],
  config: Readonly<Record<string, Readonly<Record<string, unknown>>>>,
  options: { readonly stop?: number; readonly settings?: Readonly<Record<string, unknown>> } = {},
): Promise<ChainRun> {
  const node = await TapeNode.start({ records });
  // The tests' custom network takes the tape's genesis; a named network has its own.
  const network = options.settings?.network;
  const genesisHash = network === undefined || network === "custom" ? genesisOf(records) : undefined;
  const extra = { node: node.url, ...(genesisHash === undefined ? {} : { genesisHash }), ...options.settings };
  const entries = [
    core(db.setting, 0, { extra, ...(options.stop === undefined ? {} : { stop: options.stop }) }),
    ...SHIELDED_CORE.map((module) => entryOf(module, 0)),
    ...user.map((module) => entryOf(module, 0, config[module.id] ?? {})),
  ];
  const lines: string[] = [];
  const handle = startProcess({
    declarations: chainDeclarations(user, { core: SHIELDED_CORE }),
    config: { data: { entries } },
    source: (entry, shared) => nodeSourceOf(entry, shared),
    log: (line) => lines.push(line),
  });
  return {
    handle,
    lines,
    async get(path, init = {}) {
      const response = await handle.api.fetch(new Request(`http://umbradb.test${path}`, init));
      const bytes = new Uint8Array(await response.arrayBuffer());
      let json: unknown;
      try {
        json = JSON.parse(Buffer.from(bytes).toString("utf8"));
      } catch {
        json = undefined;
      }
      return { status: response.status, bytes, json, headers: response.headers };
    },
    async close() {
      try {
        await handle.stop();
      } finally {
        await node.close();
      }
    },
  };
}

/** Waits until `GET /mod-shielded/manifest` answers the manifest of `height`; rejects after `ms` with the run's log. */
export async function manifestAt(run: ChainRun, height: number, ms = 180_000): Promise<Record<string, any>> {
  const until = Date.now() + ms;
  for (;;) {
    const got = await run.get("/mod-shielded/manifest");
    if (got.status === 200 && got.json?.height === height) return got.json as Record<string, any>;
    // A process stopped at its configured height still serves; any other end is a failure.
    const ended = run.handle.status().ended;
    if (Date.now() > until || (ended !== null && ended !== undefined && ended.kind !== "stopped")) {
      throw new Error(`no manifest of ${height}: ${got.status} ${Buffer.from(got.bytes).toString("utf8").slice(0, 300)}; log ${run.lines.slice(-20).join(" | ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const RECORD_BYTES = 98;

/**
 * A test stand-in for the table part of `commitments` (`mod-shielded-outputs`' part): one 98-byte record per stored output, its
 * commitment's first 16 bytes then zeros, read from the stored rows, so the name can be published with the file part
 * under test.
 */
export function storedTablePart(id = "test-commitments-table"): ModuleDeclaration {
  const recordOf = (commitment: unknown): Uint8Array => {
    const record = new Uint8Array(RECORD_BYTES);
    record.set(Uint8Array.from(commitment as Uint8Array).subarray(0, 16));
    return record;
  };
  const commitmentsUpTo = async (read: RowRead, height: number, first: number, end: number): Promise<Uint8Array[]> => {
    const rows = await read.query(
      `SELECT commitment FROM ${EVENTS_TABLE} WHERE kind = 'zswap-output' AND height <= $1::bigint AND tree_index >= $2::bigint AND tree_index < $3::bigint ORDER BY tree_index`,
      [height, first, end],
    );
    return rows.map((row) => recordOf(row.commitment));
  };
  const countAt = async (read: RowRead, height: number): Promise<number> => {
    const [row] = await read.query(`SELECT count(*)::int AS n FROM ${EVENTS_TABLE} WHERE kind = 'zswap-output' AND height <= $1::bigint`, [height]);
    return Number(row!.n);
  };
  const builder: SubmoduleBuilder = {
    async start(start: BuilderStart) {
      const source: RecordSource = {
        count: (height) => start.reads.read((read) => countAt(read, height)),
        async *read(height, first, end) {
          yield await start.reads.read((read) => commitmentsUpTo(read, height, first, end));
        },
      };
      return { files: {}, sources: { commitments: source } };
    },
    async block({ height, read }: BuilderBlock) {
      const rows = await read.query(`SELECT commitment FROM ${EVENTS_TABLE} WHERE kind = 'zswap-output' AND height = $1::bigint ORDER BY tx_index, event_index`, [height]);
      return { changes: { commitments: { appended: rows.map((row) => recordOf(row.commitment)) } } };
    },
    async close() {},
  };
  return defineModule({
    id,
    version: "1.0.0",
    requires: ["mod-shielded-registry"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-start-api"(p) {
        shieldedRegistryOf(p).register({ id, names: { commitments: ["table"] }, builder });
      },
    },
  }) as ModuleDeclaration;
}
