import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";

import { MOD_SHIELDED_COMMITMENTS } from "../../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { MOD_SHIELDED_NULLIFIERS } from "../../../src/features/mod-shielded-nullifiers/mod-shielded-nullifiers.js";
import { MOD_SHIELDED_OUTPUTS } from "../../../src/features/mod-shielded-outputs/mod-shielded-outputs.js";
import { MOD_SHIELDED_PATHS } from "../../../src/features/mod-shielded-paths/mod-shielded-paths.js";
import { modShielded } from "../../../src/features/mod-shielded/mod-shielded.js";
import { defineModule, type ModuleDeclaration } from "../../../src/modules/declaration.js";
import { instantiateIpirClient, type IpirRequest } from "../../../src/private-sync/ipir-sp/client/index.js";
import { GROUP_SIZE, NODE_BYTES, rootFromStored } from "../../../src/private-sync/merkle/index.js";
import {
  IPIR_SP_1,
  type Manifest,
  placeKey,
  placeRecord,
  READ_RECORD_BYTES,
  readRecord,
  recordOfRow,
  treeSize,
} from "../../../src/private-sync/tables/index.js";
import type { ProcessHandle } from "../../../src/runner/process.js";
import { etagOf } from "../../private-sync/file-etag.js";
import { RAW } from "../../ledger/adapter-fixtures.js";
import { addonOrSkip } from "../../private-sync/ipir-sp/helpers.js";
import { scriptedRandom, wasmBytes } from "../../private-sync/ipir-sp/client/vectors.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { clientMasks } from "../../private-sync/tables/module/paths/group-table.js";
import { PROCESS_BACKENDS, type ProcessDatabase } from "../../runner/process-backends.js";
import { manifestAt, startChain } from "../mod-shielded-commitments/chain-harness.js";
import { readHeight, sendCalls } from "../mod-shielded-outputs/sync.js";
import { settle } from "../mod-shielded-outputs/wallet.js";
import { ledgerHash, spendFromPath } from "../mod-shielded-paths/ledger-chain.js";
import { PathWallet } from "../mod-shielded-paths/wallet.js";
import { FIXTURE_COUNTS, FIXTURE_HEAD, type FixtureChain, type FixtureWallet, fixtureChain } from "./fixture-chain.js";

/**
 * `mod-shielded` with its four submodules together, all real, in the process over the fixture chain's ledger
 * transactions and the server's IPIR+SP add-on, on both backends: `mod-shielded-commitments` (the commitments file),
 * `mod-shielded-outputs` (the commitments' table of read records), `mod-shielded-nullifiers` (the nullifier file and
 * table) and `mod-shielded-paths` (the group roots and the group table). The module starts at height {@link START}
 * whatever the speed of the blocks: its `startWithin` lets it start no earlier, and the process's loop is held once that
 * height committed and goes on once the module published it. At every height the module published: the manifest names all of them; the two files hold the entries the
 * chain gave by then; the row of the commitments' table a wallet reads by PIR holds the stored outputs' records up to the
 * file's entries and zeros after, the match of the wallet's own output in it settles to its coin, and its commitment is
 * the stored one; the path tree's size is the commitments file's entries, and the group a wallet reads by PIR through
 * the listener holds exactly those commitments; the path assembled from it leads to the stored root, and the spend built
 * from that path alone is taken by the chain's Zswap state. Skipped without the add-on unless
 * `UMBRADB_IPIR_SP_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const ledger = RAW.v9;

/** The height the module starts at: one with outputs, before a block without any and before every spend. */
const START = 1;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));

/** What `core-ledger-state` stored of the chain: the outputs in tree order and the tree after each height. */
interface Stored {
  /** Each output's commitment, by position, and the file's reference entry: its ciphertext's first 36 bytes or zeros. */
  readonly commitments: Uint8Array[];
  readonly entries: Uint8Array;
  /** Each output's read record, by position, from its commitment and ciphertext. */
  readonly records: Uint8Array[];
  /** By height: the tree's size and root (32 little-endian bytes). */
  readonly sizes: Map<number, number>;
  readonly roots: Map<number, Uint8Array>;
}

async function stored(db: ProcessDatabase): Promise<Stored> {
  const outputs = await db.query(
    `SELECT tree_index::int AS position, commitment, ciphertext FROM core_ledger_state.zswap_outputs
     ORDER BY height, tx_index, event_index`,
  );
  expect(outputs.map((o) => Number(o.position))).toEqual(Array.from({ length: FIXTURE_COUNTS.outputs }, (_, i) => i));
  const commitments = outputs.map((o) => Uint8Array.from(o.commitment as Uint8Array));
  const ciphertexts = outputs.map((o) => (o.ciphertext === null ? null : Uint8Array.from(o.ciphertext as Uint8Array)));
  const entries = Buffer.concat(ciphertexts.map((c) => (c === null ? new Uint8Array(36) : c.subarray(0, 36))));
  const states = await db.query(
    `SELECT s.height::int AS h, (SELECT t.first_free FROM core_ledger_state.zswap_tree t WHERE t.height <= s.height ORDER BY t.height DESC LIMIT 1)::int AS n, (SELECT t.root FROM core_ledger_state.zswap_tree t WHERE t.height <= s.height ORDER BY t.height DESC LIMIT 1) AS root FROM core_ledger_state.states s`,
  );
  return {
    commitments,
    entries,
    records: commitments.map((c, p) => readRecord(c, ciphertexts[p]!)),
    sizes: new Map(states.map((s) => [Number(s.h), Number(s.n)])),
    roots: new Map(states.map((s) => [Number(s.h), rootFromStored(Uint8Array.from(s.root as Uint8Array))])),
  };
}

type CoinInfo = ReturnType<typeof ledger.createShieldedCoinInfo>;

/** A wallet's coins left unspent after the chain's last block, by tree position: what a spend can still take. */
function unspentCoins(wallet: FixtureWallet): Map<number, CoinInfo> {
  return new Map([...wallet.local.coins].map((c) => [Number(c.mt_index), { type: c.type, nonce: c.nonce, value: c.value }]));
}

/** Every key of `commitments` whose record lies in row `row` of table `table`, within the `columns` an answer decodes to. */
function keysOfRow(manifest: Manifest, table: number, row: number, columns: number): number[] {
  const entry = manifest.names.commitments!;
  const layout = { rows: entry.rows!, tables: entry.tables! };
  const keys: number[] = [];
  // Keys run through the served column blocks in order: the first past them ends the row.
  for (let key = 0; ; key++) {
    const place = placeRecord(IPIR_SP_1, READ_RECORD_BYTES, layout, key);
    if (place.lastColumn >= columns) return keys;
    if (place.table === table && place.row === row) keys.push(key);
  }
}

/** A test module that holds the process's loop once `height` committed, through `hold`. */
function holdAfter(height: number, hold: () => void): ModuleDeclaration {
  return defineModule({
    id: "test-hold-after",
    version: "1.0.0",
    requires: ["blocks"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-after-db-write"(_p, b) {
        if (Number(b.height) === height) hold();
      },
    },
  }) as ModuleDeclaration;
}

describe.skipIf(addon === undefined)(`mod-shielded with its four submodules over the add-on${skip}`, () => {
  let chain: FixtureChain;
  beforeAll(async () => {
    chain = await fixtureChain();
  }, 300_000);

  describe.each(PROCESS_BACKENDS)("on $name", (backend) => {
    const folder = tempFolder();
    beforeAll(() => backend.start(), 180_000);
    afterAll(async () => {
      await backend.stop();
      folder.done();
    }, 60_000);

    it("publishes every name at each height, the files the chain gives, tables of the file's entries, a coin settled from its record and a path by PIR the ledger takes", async () => {
      const db = await backend.database();
      let handle: ProcessHandle | undefined;
      const hold = holdAfter(START, () => {
        if (handle === undefined) throw new Error(`height ${START} committed before the test could hold the process`);
        void handle.pause();
      });
      const run = await startChain(
        db,
        chain.scenario.records,
        [modShielded(() => addon!), MOD_SHIELDED_COMMITMENTS, MOD_SHIELDED_OUTPUTS, MOD_SHIELDED_NULLIFIERS, MOD_SHIELDED_PATHS, hold],
        // Its start comes no earlier than `START` (the head, told before height 0, is `FIXTURE_HEAD`), and the hold makes it no later.
        { "mod-shielded": { folder: folder.path, startWithin: FIXTURE_HEAD - START, chunks: { commitments: 2000, nullifiers: 2000, paths: 8 } } },
        { settings: { listen: { api: "127.0.0.1:0" } } },
      );
      handle = run.handle;
      try {
        // Held after the start height: the module starts there, then the chain goes on to its head.
        await manifestAt(run, START);
        run.handle.resume();
        const head = await manifestAt(run, FIXTURE_HEAD);
        expect(head.oldestHeight, "the module started at the height held").toBe(START);
        const chainRows = await stored(db);
        const api = run.handle.listening().api!;
        const origin = `http://${api.host.includes(":") ? `[${api.host}]` : api.host}:${api.port}`;
        const wallet = new PathWallet(`${origin}/mod-shielded`, IPIR_SP_1, ledgerHash);
        const nullifiers = Buffer.concat(chain.spends.map((s) => fromHex(s.nullifier).subarray(0, 7)));

        // The files at the head: the commitments as stored, the nullifiers as the chain spent them.
        expect(hex((await run.get("/mod-shielded/file/commitments")).bytes)).toBe(hex(chainRows.entries));
        expect(hex((await run.get("/mod-shielded/file/nullifiers")).bytes)).toBe(hex(nullifiers));
        expect(chainRows.commitments.map(hex).sort()).toEqual([...chain.received.A, ...chain.received.B, ...chain.received.contract].sort());

        // Each wallet: its outputs' positions below a size, and its coins a spend can take at each height, unspent at the head.
        const owners = (["A", "B"] as const).map((name) => ({ name, wallet: chain.wallets[name], keys: chain.wallets[name].keys, coins: unspentCoins(chain.wallets[name]) }));
        const owned = (name: "A" | "B", below: number): number[] =>
          chainRows.commitments.flatMap((c, p) => (p < below && chain.received[name].includes(hex(c)) ? [p] : []));
        // The header of a client's masks file: the profile's magic and the setup identifier, which a table of the same rows gives.
        const headerOf = async (rows: number): Promise<Uint8Array> => {
          const probe = await addon!.build({ rows, capacity: 1, cells: new Uint16Array(rows * IPIR_SP_1.ring) });
          try {
            return probe.table.publishedMasks().bytes.slice(0, IPIR_SP_1.headerBytes);
          } finally {
            probe.table.release();
          }
        };

        let spends = 0;
        let settled = 0;
        for (let h = START; h <= FIXTURE_HEAD; h++) {
          const manifest: Manifest = await wallet.manifest(h);
          const named = Object.keys((await run.get(`/mod-shielded/${h}/manifest`)).json as object);
          expect(named, `the names at ${h}`).toEqual(expect.arrayContaining(["commitments", "nullifiers", "paths", "date-map"]));
          const size = chainRows.sizes.get(h)!;
          expect(size, `the tree's size at ${h}`).toBeGreaterThan(0);
          // The commitments file: an entry a stored output, as at this height.
          expect([manifest.names.commitments!.entries, manifest.names.commitments!.etag], `commitments at ${h}`).toEqual([size, etagOf("mod-shielded", manifest, "commitments", chainRows.entries.subarray(0, 36 * size))]);
          // The nullifier file: the spends made by this height, in chain order.
          const spent = chain.spends.filter((s) => s.height <= h).length;
          expect([manifest.names.nullifiers!.entries, manifest.names.nullifiers!.etag], `nullifiers at ${h}`).toEqual([spent, etagOf("mod-shielded", manifest, "nullifiers", nullifiers.subarray(0, 7 * spent))]);
          // The path tree: its size the commitments file's entries, its root the stored one.
          expect(treeSize(manifest, "paths"), `the path tree's size at ${h}`).toBe(size);
          expect(manifest.names.paths!.root, `the root at ${h}`).toBe(hex(chainRows.roots.get(h)!));

          // A wallet's read of its first output's record by PIR, through the query route of `commitments`.
          const outputs = manifest.names.commitments!;
          for (const owner of owners) {
            const read = await readHeight(run, h, owner.wallet.secret);
            expect(read.matches, `${owner.name}'s matches at ${h}`).toEqual(owned(owner.name, size));
            const position = read.matches[0]!;
            const masks = clientMasks(await headerOf(outputs.rows!), read.masks.map((m) => m.bytes));
            const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`four submodules, ${owner.name}'s output at ${h}`).source });
            const client = ipir.client({ rows: outputs.rows!, cols: outputs.cols!, masks });
            try {
              const place = placeKey(read.manifest, "commitments", position);
              let cells: Uint16Array | undefined;
              for (const sent of await sendCalls<IpirRequest>(run, read.manifest, [position], "full", { request: (_setup, row) => client.request(row) })) {
                sent.answers.forEach((a, i) => {
                  if (!a.real) return;
                  const decoded = client.decode(sent.requests[i]!.state, a.answer);
                  if (a.table === place.table && a.row === place.row) cells = decoded;
                });
              }
              expect(cells, `${owner.name}'s row of ${position} at ${h}`).toBeDefined();
              // The row holds the stored outputs' records up to the file's entries, and zeros after: the table's count is the file's.
              const keys = keysOfRow(read.manifest, place.table, place.row, cells!.length);
              expect(keys.some((k) => k >= size), `a key past the entries in the row at ${h}`).toBe(true);
              for (const key of keys) {
                const record = recordOfRow(IPIR_SP_1, READ_RECORD_BYTES, { rows: outputs.rows!, tables: outputs.tables! }, key, cells!);
                const want = key < size ? chainRows.records[key]! : new Uint8Array(READ_RECORD_BYTES);
                expect(hex(record), `record ${key} at ${h}`).toBe(hex(want));
              }
              // Each match in the row settles to the wallet's coin, its commitment the stored one.
              for (const p of read.matches.filter((m) => keys.includes(m))) {
                const coin = settle(read.file.subarray(36 * p, 36 * p + 36), recordOfRow(IPIR_SP_1, READ_RECORD_BYTES, { rows: outputs.rows!, tables: outputs.tables! }, p, cells!), {
                  secret: owner.wallet.secret,
                  coinPublicKey: owner.keys.coinPublicKey,
                });
                expect("coin" in coin ? coin.commitment : coin.reason, `${owner.name}'s coin at ${p}, at ${h}`).toBe(hex(chainRows.commitments[p]!));
                settled++;
              }
            } finally {
              client.free();
            }
          }

          // A wallet's read of its coin's group by PIR, through the listener.
          const entry = manifest.names.paths!;
          await wallet.refreshRoots(manifest);
          const masks = clientMasks(await headerOf(entry.rows!), await wallet.downloadMasks(manifest));
          const ipir = await instantiateIpirClient(wasmBytes(), { random: scriptedRandom(`four submodules at ${h}`).source });
          const client = ipir.client({ rows: entry.rows!, cols: entry.cols!, masks });
          try {
            for (const owner of owners) {
              const position = [...owner.coins.keys()].filter((p) => p < size).sort((a, b) => a - b)[0];
              if (position === undefined) continue;
              const { record } = await wallet.readGroup<IpirRequest>(manifest, position, { request: (_setup, row) => client.request(row) }, (read) =>
                client.decode(read.request.state, read.answer),
              );
              // The group table holds the commitments file's entries: the stored commitments, then zeros.
              const group = Math.floor(position / GROUP_SIZE);
              for (let s = 0; s < GROUP_SIZE; s++) {
                const p = group * GROUP_SIZE + s;
                const want = p < size ? chainRows.commitments[p]! : new Uint8Array(NODE_BYTES);
                expect(hex(record.subarray(s * NODE_BYTES, (s + 1) * NODE_BYTES)), `slot ${s} of group ${group} at ${h}`).toBe(hex(want));
              }
              const info = owner.coins.get(position)!;
              const own = fromHex(ledger.coinCommitment(info, owner.keys.coinPublicKey) as string);
              const path = wallet.assemble(manifest, position, record, own);
              expect(hex(path.root), `the path of ${owner.name}'s coin at ${position}, at ${h}`).toBe(hex(chainRows.roots.get(h)!));
              expect(() => spendFromPath(owner.keys, info, path, chain.zswap), `the spend of ${owner.name}'s coin at ${position}, at ${h}`).not.toThrow();
              spends++;
            }
          } finally {
            client.free();
          }
        }
        expect(settled).toBeGreaterThan(2 * (FIXTURE_HEAD - START));
        expect(spends).toBeGreaterThan(2);
      } finally {
        await run.close();
      }
    }, 600_000);
  });
});
