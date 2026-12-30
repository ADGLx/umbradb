import { createHash } from "node:crypto";

import { DUST_AREA } from "../../../src/modules/areas.js";
import type { ReadHandle } from "../../../src/db/api.js";
import { afterRead, RouteError } from "../../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import {
  assembleCall,
  type BuiltRequest,
  type CallChoice,
  countsParameter,
  FIRST_COIN_CHANGE_BYTES,
  FIRST_COIN_MAP_ENTRY_BYTES,
  FIRST_COIN_RECORD_BYTES,
  type FirstCoinChange,
  type FirstCoinMatch,
  firstCoinChangesOf,
  firstCoinMatches,
  firstCoinRecordParts,
  type Manifest,
  masksRoute,
  masksToDownload,
  type PlannedCall,
  parseManifest,
  placeKey,
  planCalls,
  type Profile,
  queryRoute,
  type RecordPlace,
  type RequestScheme,
  type RouteRefusal,
  recordOfRow,
  splitAnswers,
  withSpentTime,
} from "../../../src/private-sync/tables/index.js";
import { fileRoute, heightManifestRoute, manifestRoute, type SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import type { StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { filler } from "../../private-sync/tables/stand-in.js";
import { coinCommitment, elementBytes, elementOf } from "./ledger.js";

/**
 * The test wallet's half of `mod-dust`'s first coins, over HTTP through UmbraDB's own listener: the manifest of a
 * height; the map read from the count held (a byte range, `If-Match` its `etag`), every entry matching one of its keys
 * collected (a candidate each, never only the first); the masks of every block of `first-coins` served; the
 * records of its candidates in full or short calls, cut from the decoded rows; each candidate settled by the commitment
 * it computes from the record with its own key against the commitment the Dust tree holds at the record's position
 * (the check `paths` gives a wallet); and the change log read from the count held, its own indexes' spent times applied
 * to its records with no PIR call. It never sends a key or an index.
 */

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** Serves `core`'s five routes under `/dust` on a free port. */
export async function serve(core: SyncModuleCore, profile: Profile): Promise<{ server: ModuleApiServer; base: string }> {
  const routes = new ApiRoutes();
  const registration = routes.open("mod-dust");
  const area = DUST_AREA;
  const binary = [manifestRoute(core, toError), heightManifestRoute(core, toError), fileRoute(core, toError)];
  for (const route of binary) registration.registry.binaryRoute({ ...route, area });
  registration.registry.binaryRoute({ ...masksRoute(core.served, core.masks, toError, { profile }), area });
  registration.registry.binaryQueryRoute({ ...queryRoute(core.served, core.answerer, toError, afterRead, { profile }), area });
  registration.close();
  routes.check();
  // The envelope's chain data view reads the block hash of the read's height: the module's routes read nothing else.
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000, onError: () => undefined });
  const server = await listenModuleApi(api, "127.0.0.1:0");
  return { server, base: `http://127.0.0.1:${server.port}/${area.name}` };
}

/** A request the wallet made: what the privacy checks read. */
export interface Asked {
  readonly method: string;
  readonly path: string;
  readonly bytes: number;
}

/** What the decoder of a real request is given. */
export interface ToDecode<R> {
  readonly plan: PlannedCall;
  readonly request: R;
  readonly table: number;
  readonly row: number;
  readonly answer: Uint8Array;
}

/** A candidate settled: its index, the key it matched, its record, and whether the record's commitment is the tree's. */
export interface Settled {
  readonly index: number;
  readonly key: number;
  readonly record: Uint8Array;
  readonly own: boolean;
}

export class FirstCoinWallet {
  readonly base: string;
  readonly profile: Profile;
  /** Its Dust public keys, 32 bytes little-endian. */
  readonly keys: readonly Uint8Array[];
  readonly asked: Asked[] = [];
  /** Its copy of `file/first-coins`, entries 0 to its length / 4. */
  map: Uint8Array = new Uint8Array(0);
  /** The change log's entries it has applied: none held until its first full read of its records. */
  changesHeld: number | undefined;
  /** Its own first coins' records, by index. */
  readonly records = new Map<number, Uint8Array>();

  constructor(base: string, profile: Profile, keys: readonly bigint[]) {
    this.base = base;
    this.profile = profile;
    this.keys = keys.map(elementBytes);
  }

  async #fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(`${this.base}/${path}`, init);
    const body = init.body as Uint8Array | undefined;
    this.asked.push({ method: init.method ?? "GET", path, bytes: body?.byteLength ?? 0 });
    return response;
  }

  async #bytes(path: string, init: RequestInit = {}): Promise<Uint8Array> {
    const response = await this.#fetch(path, init);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (response.status !== 200 && response.status !== 206) throw new Error(`${init.method ?? "GET"} ${path}: ${response.status} ${Buffer.from(bytes).toString()}`);
    return bytes;
  }

  /** The manifest of `height`. */
  async manifest(height: number): Promise<Manifest> {
    return parseManifest("mod-dust", Buffer.from(await this.#bytes(`${height}/manifest`)).toString("utf8"), [this.profile]);
  }

  /** A byte range of a file as the manifest gives it (`If-Match` its `etag`); empty for an empty range. */
  async #range(manifest: Manifest, name: string, start: number, end: number): Promise<Uint8Array> {
    if (end <= start) return new Uint8Array(0);
    return this.#bytes(`file/${name}`, { headers: { range: `bytes=${start}-${end - 1}`, "if-match": `"${manifest.names[name]!.etag}"` } });
  }

  /** Reads the map's entries past those held, up to the manifest's; returns the new entries' matches, every one. */
  async refreshMap(manifest: Manifest): Promise<FirstCoinMatch[]> {
    const held = this.map.length / FIRST_COIN_MAP_ENTRY_BYTES;
    const entries = manifest.names["first-coins"]!.entries!;
    const added = await this.#range(manifest, "first-coins", held * FIRST_COIN_MAP_ENTRY_BYTES, entries * FIRST_COIN_MAP_ENTRY_BYTES);
    this.map = Buffer.concat([this.map, added]);
    return firstCoinMatches(added, this.keys, held);
  }

  /** Every entry of the map held that matches one of its keys. */
  candidates(): FirstCoinMatch[] {
    return firstCoinMatches(this.map, this.keys);
  }

  /** The masks of every block of `first-coins` served at the manifest's height, in the list's order. */
  async downloadMasks(manifest: Manifest): Promise<Uint8Array[]> {
    const masks: Uint8Array[] = [];
    for (const part of masksToDownload(manifest, ["first-coins"])) masks.push(await this.#bytes(`${part.route}?genesis=${manifest.genesis}`));
    return masks;
  }

  /** The records of `indexes` at the manifest's height, in full or short calls; `decode` gives a real request's row cells. */
  async readRecords<R extends BuiltRequest>(
    manifest: Manifest,
    indexes: readonly number[],
    call: CallChoice,
    scheme: RequestScheme<R>,
    decode: (read: ToDecode<R>) => Promise<Uint16Array> | Uint16Array,
  ): Promise<Map<number, Uint8Array>> {
    const entry = manifest.names["first-coins"]!;
    const layout = { rows: entry.rows!, tables: entry.tables! };
    const places = new Map<number, RecordPlace>(indexes.map((i) => [i, placeKey(manifest, "first-coins", i)]));
    const out = new Map<number, Uint8Array>();
    for (const plan of planCalls(manifest, "first-coins", [...places.values()].map((p) => ({ table: p.table, row: p.row })), call)) {
      const assembled = await assembleCall(plan, scheme);
      const counts = countsParameter(plan.layout);
      const route = `${manifest.height}/query/first-coins?genesis=${manifest.genesis}${counts === undefined ? "" : `&counts=${counts}`}`;
      const answer = await this.#bytes(route, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: assembled.body as Uint8Array<ArrayBuffer> });
      const answers = splitAnswers(plan, answer);
      for (let i = 0; i < answers.length; i++) {
        const a = answers[i]!;
        if (!a.real) continue;
        const cells = await decode({ plan, request: assembled.requests[i]!, table: a.table, row: a.row, answer: a.answer });
        for (const [index, place] of places) {
          if (place.table === a.table && place.row === a.row) out.set(index, recordOfRow(this.profile, FIRST_COIN_RECORD_BYTES, layout, index, cells));
        }
      }
    }
    return out;
  }

  /**
   * Settles each candidate: the commitment computed from its record with the key it matched, against the commitment
   * the Dust commitment tree holds at the record's position (`commitmentAt`). Its own are kept in `records`.
   */
  settle(matches: readonly FirstCoinMatch[], records: ReadonlyMap<number, Uint8Array>, commitmentAt: (position: bigint) => Uint8Array | undefined): Settled[] {
    return matches.map((m) => {
      const record = records.get(m.index);
      if (record === undefined) throw new Error(`no record of candidate ${m.index}`);
      const parts = firstCoinRecordParts(record);
      const tree = commitmentAt(parts.position);
      const own = tree !== undefined && Buffer.from(coinCommitment(elementOf(this.keys[m.key]!), parts)).equals(Buffer.from(tree));
      if (own) this.records.set(m.index, record);
      return { index: m.index, key: m.key, record, own };
    });
  }

  /**
   * Brings its records' spent times to the manifest's height from the change log: the range since the count held, its
   * own indexes' entries applied in order. A wallet that holds no count reads none of it (its records are read by PIR
   * at this height) and holds the manifest's count from then on.
   */
  async applyChanges(manifest: Manifest): Promise<FirstCoinChange[]> {
    const entries = manifest.names["first-coins-changes"]!.entries!;
    const held = this.changesHeld;
    this.changesHeld = entries;
    if (held === undefined) return [];
    const range = await this.#range(manifest, "first-coins-changes", held * FIRST_COIN_CHANGE_BYTES, entries * FIRST_COIN_CHANGE_BYTES);
    const mine = firstCoinChangesOf(range, this.records.keys());
    for (const change of mine) this.records.set(change.index, withSpentTime(this.records.get(change.index)!, change.spentTime));
    return mine;
  }
}

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The cells of `row` across a stand-in table's served blocks, as a decoded answer gives them: read from the engine (the
 * stand-in's answer carries a digest of them, never the cells), and accepted only when the answer is the one the
 * stand-in gives for those cells and this request. The table serves the manifest's height (the latest).
 */
export function standInDecode(table: StandInTable, profile: Profile, read: { readonly row: number; readonly request: { readonly bytes: Uint8Array }; readonly answer: Uint8Array }): Uint16Array {
  const cells = new Uint16Array(table.served * profile.ring);
  for (let b = 0; b < table.served; b++) {
    const block = table.cellsOf(b);
    for (let c = 0; c < profile.ring; c++) cells[b * profile.ring + c] = block[c * table.rows + read.row]!;
  }
  const want = filler(`answer/${sha(new Uint8Array(cells.buffer))}/${sha(read.request.bytes)}`, read.answer.byteLength);
  if (!Buffer.from(want).equals(Buffer.from(read.answer))) throw new Error("the stand-in's answer is not the one these cells give");
  return cells;
}
