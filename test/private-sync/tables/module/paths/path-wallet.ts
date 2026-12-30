import { areaOf } from "../../windows.js";
import type { ReadHandle } from "../../../../../src/db/api.js";
import { afterRead, RouteError } from "../../../../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../../../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../../../../src/runner/module-api.js";
import { GROUP_SIZE, type MerklePath, merklePath, NODE_BYTES, type TreeHash, type TreeId, type UpperMemo } from "../../../../../src/private-sync/merkle/index.js";
import {
  assembleCall,
  type BuiltRequest,
  type Manifest,
  masksRoute,
  masksToDownload,
  parseManifest,
  pathOf,
  type PathPlace,
  type PlannedCall,
  planCalls,
  type Profile,
  queryRoute,
  type RequestScheme,
  type RouteRefusal,
  recordOfRow,
  splitAnswers,
  treeSize,
} from "../../../../../src/private-sync/tables/index.js";
import type { SyncModule } from "../../../../../src/private-sync/tables/manifest.js";
import { fileRoute, heightManifestRoute, manifestRoute, type SyncModuleCore } from "../../../../../src/private-sync/tables/module/index.js";
import { standInScheme } from "../../stand-in.js";

/**
 * The test wallet's half of a path read, for any sync module's group name (`paths` of `mod-shielded` and `mod-dust`,
 * `mod-dust`'s `generation-paths`), over HTTP through UmbraDB's own listener: the manifest of a height, the group roots
 * of `file/<name>` (from the count held), the masks of every block of the name holding records, its positions' groups in
 * one padded call, each record cut from the decoded row, its slot checked against the wallet's own value (a commitment,
 * a generation leaf), and the path assembled against the manifest's `root`.
 */

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** Serves `core`'s five routes under its area on a free port. */
export async function serve(core: SyncModuleCore, profile: Profile): Promise<{ server: ModuleApiServer; base: string }> {
  const routes = new ApiRoutes();
  const registration = routes.open(core.module);
  const area = areaOf(core.module);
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

/** What a wallet's requests to the server were: the routes it asked, for the privacy checks. */
export interface Asked {
  readonly method: string;
  readonly path: string;
  readonly bytes: number;
}

/** A group read from a decoded row: the position asked, its group's place, and the group's record. */
export interface GroupRead {
  readonly position: number;
  readonly place: PathPlace;
  readonly record: Uint8Array;
}

export class PathWallet {
  readonly base: string;
  readonly profile: Profile;
  readonly hash: TreeHash;
  /** The sync module whose manifests it reads. */
  readonly module: SyncModule;
  /** The group name it reads: `paths` by default. */
  readonly name: string;
  /** Every request made, in order. */
  readonly asked: Asked[] = [];
  /** The group roots held: a prefix of `file/<name>`. */
  roots: Uint8Array = new Uint8Array(0);

  constructor(base: string, profile: Profile, hash: TreeHash, module: SyncModule = "mod-shielded", name = "paths") {
    this.base = base;
    this.profile = profile;
    this.hash = hash;
    this.module = module;
    this.name = name;
  }

  async #get(path: string, init: RequestInit = {}): Promise<Response> {
    // One connection per request. The server shares this process, and a test's ledger calls between two requests can
    // hold the event loop longer than the server keeps an idle connection: a request sent on a reused one is then reset.
    const headers = new Headers(init.headers);
    headers.set("connection", "close");
    const response = await fetch(`${this.base}/${path}`, { ...init, headers });
    const body = init.body as Uint8Array | undefined;
    this.asked.push({ method: init.method ?? "GET", path, bytes: body?.byteLength ?? 0 });
    return response;
  }

  async #bytes(path: string, init: RequestInit = {}): Promise<Uint8Array> {
    const response = await this.#get(path, init);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (response.status !== 200 && response.status !== 206) throw new Error(`${init.method ?? "GET"} ${path}: ${response.status} ${Buffer.from(bytes).toString()}`);
    return bytes;
  }

  /** The manifest of `height`. */
  async manifest(height: number): Promise<Manifest> {
    return parseManifest(this.module, Buffer.from(await this.#bytes(`${height}/manifest`)).toString("utf8"), [this.profile]);
  }

  /** Brings the group roots held to `manifest`'s full groups: only the entries past those held are read. */
  async refreshRoots(manifest: Manifest): Promise<number> {
    const full = Math.floor(treeSize(manifest, this.name) / GROUP_SIZE);
    const held = this.roots.length / NODE_BYTES;
    if (full <= held) return 0;
    const range = `bytes=${held * NODE_BYTES}-${full * NODE_BYTES - 1}`;
    const added = await this.#bytes(`file/${this.name}`, { headers: { range } });
    const roots = new Uint8Array(full * NODE_BYTES);
    roots.set(this.roots);
    roots.set(added, held * NODE_BYTES);
    this.roots = roots;
    return full - held;
  }

  /** Downloads the masks of every block of the name holding records, as a wallet does at each sync, in their order. */
  async downloadMasks(manifest: Manifest): Promise<Uint8Array[]> {
    const masks: Uint8Array[] = [];
    for (const part of masksToDownload(manifest, [this.name])) masks.push(await this.#bytes(`${part.route}?genesis=${manifest.genesis}`));
    return masks;
  }

  /** Reads group of `position` in a full padded call at `manifest`'s height; `decode` gives the real request's row cells. */
  async readGroup<R extends BuiltRequest>(
    manifest: Manifest,
    position: number,
    scheme: RequestScheme<R>,
    decode: (read: { place: PathPlace; plan: PlannedCall; request: R; answer: Uint8Array }) => Promise<Uint16Array> | Uint16Array,
  ): Promise<{ readonly record: Uint8Array; readonly place: PathPlace; readonly callBytes: number }> {
    const place = pathOf(manifest, this.name, position);
    const [plan] = planCalls(manifest, this.name, [{ table: place.place.table, row: place.place.row }], "full");
    const call = await assembleCall(plan!, scheme);
    const answer = await this.#bytes(`${manifest.height}/query/${this.name}?genesis=${manifest.genesis}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: call.body as Uint8Array<ArrayBuffer>,
    });
    const answers = splitAnswers(plan!, answer);
    const real = answers.findIndex((a) => a.real);
    const cells = await decode({ place, plan: plan!, request: call.requests[real]!, answer: answers[real]!.answer });
    const entry = manifest.names[this.name]!;
    const record = recordOfRow(this.profile, 8192, { rows: entry.rows!, tables: entry.tables! }, place.group, cells);
    return { record, place, callBytes: call.body.byteLength };
  }

  /**
   * Reads the groups of `positions` (none, one or several) in full padded calls at `manifest`'s height: one call while
   * the rows fit its requests, so a wallet with no group to read sends a call of the same size. `decode` gives a real
   * request's row cells.
   */
  async readGroups<R extends BuiltRequest>(
    manifest: Manifest,
    positions: readonly number[],
    scheme: RequestScheme<R>,
    decode: (read: { place: PathPlace; plan: PlannedCall; request: R; answer: Uint8Array }) => Promise<Uint16Array> | Uint16Array,
  ): Promise<{ readonly groups: readonly GroupRead[]; readonly calls: number; readonly callBytes: number[] }> {
    const places = positions.map((position) => pathOf(manifest, this.name, position));
    const plans = planCalls(manifest, this.name, places.map((p) => ({ table: p.place.table, row: p.place.row })), "full");
    const entry = manifest.names[this.name]!;
    const cells = new Map<string, Uint16Array>();
    const callBytes: number[] = [];
    for (const plan of plans) {
      const call = await assembleCall(plan, scheme);
      callBytes.push(call.body.byteLength);
      const answer = await this.#bytes(`${manifest.height}/query/${this.name}?genesis=${manifest.genesis}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: call.body as Uint8Array<ArrayBuffer>,
      });
      const answers = splitAnswers(plan, answer);
      for (const [i, a] of answers.entries()) {
        if (!a.real) continue;
        const place = places.find((p) => p.place.table === a.table && p.place.row === a.row)!;
        cells.set(`${a.table}/${a.row}`, await decode({ place, plan, request: call.requests[i]!, answer: a.answer }));
      }
    }
    const groups = places.map((place, i) => ({
      position: positions[i]!,
      place,
      record: recordOfRow(this.profile, 8192, { rows: entry.rows!, tables: entry.tables! }, place.group, cells.get(`${place.place.table}/${place.place.row}`)!),
    }));
    return { groups, calls: plans.length, callBytes };
  }

  /**
   * Refreshes the path of `position`, last read at `held.manifest`'s height, at `height`: the newer manifest, the new
   * entries of `file/<name>`, the masks of every block of the name holding records, and the position's group read again
   * in a padded call whether it was full or still filling at the older height. A read made only for a group still
   * filling would tell the server that group, group ⌊size / 256⌋ of the older height, and so place the coin in it. A
   * group that was full then must come back with the record held: a full group's record never changes.
   */
  async refresh<R extends BuiltRequest>(
    height: number,
    position: number,
    own: Uint8Array,
    held: { readonly manifest: Manifest; readonly record: Uint8Array },
    scheme: RequestScheme<R>,
    decoder: (manifest: Manifest) => (read: { place: PathPlace; plan: PlannedCall; request: R; answer: Uint8Array }) => Promise<Uint16Array> | Uint16Array,
  ): Promise<{ readonly manifest: Manifest; readonly path: MerklePath }> {
    const manifest = await this.manifest(height);
    await this.refreshRoots(manifest);
    await this.downloadMasks(manifest);
    const { record } = await this.readGroup(manifest, position, scheme, decoder(manifest));
    const wasFull = Math.floor(position / GROUP_SIZE) < Math.floor(treeSize(held.manifest, this.name) / GROUP_SIZE);
    if (wasFull && !Buffer.from(record).equals(Buffer.from(held.record))) throw new Error(`the record of full group ${Math.floor(position / GROUP_SIZE)} changed`);
    return { manifest, path: this.assemble(manifest, position, record, own) };
  }

  /**
   * The path of `position` at `manifest`'s height from `record` and the roots held: the slot must hold `own` (all 32
   * bytes), and the path must lead to the manifest's root.
   */
  assemble(manifest: Manifest, position: number, record: Uint8Array, own: Uint8Array, options: { memo?: UpperMemo; tree?: TreeId } = {}): MerklePath {
    const slot = position % GROUP_SIZE;
    const held = record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES);
    if (!Buffer.from(held).equals(Buffer.from(own))) throw new Error(`the record's slot ${slot} does not hold the wallet's commitment`);
    const entry = manifest.names[this.name]!;
    const roots = { size: treeSize(manifest, this.name), closedRoots: this.roots, openRoot: Uint8Array.from(Buffer.from(entry.openRoot!, "hex")) };
    return merklePath(this.hash, roots, position, record, { expectedRoot: Uint8Array.from(Buffer.from(entry.root!, "hex")), ...options });
  }
}

/** The stand-in's scheme behind the wallet's seam: a request of the row in the clear. */
export const STAND_IN_SCHEME = standInScheme;
