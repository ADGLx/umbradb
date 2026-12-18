import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { DUST_AREA } from "../../../src/modules/areas.js";
import type { ReadHandle } from "../../../src/db/api.js";
import { RouteError } from "../../../src/modules/route.js";
import { decodeSpendChunks, encodeSpendChunk, type RouteRefusal, SPEND_CHUNK_ENTRIES, type SpendFileEntry, spendIndexEntry, spendIndexStarts } from "../../../src/private-sync/tables/index.js";
import { fileEtag } from "../../../src/private-sync/tables/files/index.js";
import { FILE_READ_BYTES, fileRoute, type PublishedState } from "../../../src/private-sync/tables/module/index.js";
import { listenModuleApi, type ModuleApiServer } from "../../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import { RangedReadStopped, readToEnd, type WalletGet } from "./ranged-read.js";

/**
 * A Dust spend file longer than the file route's limit (8 MiB), served by `mod-dust`'s file route through UmbraDB's own
 * listener, read as `docs/private-sync/dust/spend-file.md` has a wallet read it: one range from a chunk's start to the
 * end is answered `206` with its first 8 MiB, its `Content-Range` naming them, and the whole file asked without a range
 * is refused `429`; ranges of at most the limit with one `If-Match` read the whole file, the length from the first
 * `Content-Range`; a file that moves on between two ranges is `412`.
 */

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Chunks of made-up spends until the file passes `bytes`: each fee unique, so an entry takes about 14 bytes. */
function spendFile(bytes: number, seed: number): { file: Uint8Array; index: Uint8Array } {
  const chunks: Uint8Array[] = [];
  const starts: number[] = [];
  let size = 0;
  let x = seed >>> 0;
  for (let first = 0; size <= bytes; first += SPEND_CHUNK_ENTRIES) {
    const entries: SpendFileEntry[] = [];
    for (let i = 0; i < SPEND_CHUNK_ENTRIES; i++) {
      x = (Math.imul(x, 1_664_525) + 1_013_904_223) >>> 0;
      const e = first + i;
      entries.push({ prefix: Uint8Array.of(x & 255, (x >>> 8) & 255, (x >>> 16) & 255, x >>> 24), declaredTime: 1_794_000_000 + 3 * e, fee: 100_000_000_000_000n + BigInt(x), position: e });
    }
    starts.push(size);
    const chunk = encodeSpendChunk(first, 1_000, entries);
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const file = new Uint8Array(size);
  chunks.reduce((at, chunk) => (file.set(chunk, at), at + chunk.byteLength), 0);
  return { file, index: Uint8Array.from(starts.flatMap((s) => [...spendIndexEntry(s)])) };
}

/** The chain the stand-in state serves: its genesis and the era its Dust files begin at. */
const CHAIN = { genesis: "ab".repeat(32), eraFirstHeight: 1 };

/** A file's etag on that chain: of its bytes, the genesis, the era, mod-dust and its name. */
const etagOf = (name: string, bytes: Uint8Array): string => fileEtag({ genesis: CHAIN.genesis, era: CHAIN.eraFirstHeight, module: "mod-dust", name }, sha256(bytes));

/** A file as the module's state gives it: its bytes and its etag. */
const snapshot = (name: string, bytes: Uint8Array) =>
  Object.freeze({ contentType: "application/octet-stream", height: 9, size: bytes.byteLength, etag: etagOf(name, bytes), read: async (start: number, end: number) => bytes.slice(start, end) });

describe("a Dust spend file longer than the file route's limit", () => {
  const first = spendFile(FILE_READ_BYTES + 3 * 1024 * 1024, 7);
  const moved = spendFile(FILE_READ_BYTES + 3 * 1024 * 1024, 8);
  let served = first;
  let server: ModuleApiServer;
  let base: string;
  let get: WalletGet;

  beforeAll(async () => {
    // mod-dust's state, by shape: a latest publication whose files are `served`'s.
    const source = {
      published: () =>
        ({
          served: { module: "mod-dust" },
          latest: {},
          manifestAt: () => undefined,
          file: (name: string) => (name === "spends" ? snapshot(name, served.file) : name === "spends-chunks" ? snapshot(name, served.index) : undefined),
        }) as unknown as PublishedState,
    };
    const routes = new ApiRoutes();
    const registration = routes.open("mod-dust");
    registration.registry.binaryRoute({ ...fileRoute(source, toError), area: DUST_AREA });
    registration.close();
    routes.check();
    const read: ReadHandle = Object.freeze({ height: 9n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
    const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000, onError: () => undefined });
    server = await listenModuleApi(api, "127.0.0.1:0");
    base = `http://127.0.0.1:${server.port}`;
    get = async (path, headers) => {
      const response = await fetch(`${base}${path}`, { headers });
      return { status: response.status, bytes: new Uint8Array(await response.arrayBuffer()), headers: response.headers };
    };
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it("is longer than the limit: one range from a chunk's start to the end is answered with its first 8 MiB, the whole file refused 429", async () => {
    expect(first.file.byteLength).toBeGreaterThan(FILE_READ_BYTES);
    const etag = etagOf("spends", first.file);
    for (const range of ["bytes=0-", `bytes=0-${first.file.byteLength - 1}`, `bytes=0-${FILE_READ_BYTES}`, `bytes=0-${FILE_READ_BYTES - 1}`]) {
      const cut = await get("/dust/file/spends", { range, "if-match": `"${etag}"` });
      expect([cut.status, cut.headers.get("content-range")], range).toEqual([206, `bytes 0-${FILE_READ_BYTES - 1}/${first.file.byteLength}`]);
      expect(Buffer.from(cut.bytes).equals(Buffer.from(first.file.subarray(0, FILE_READ_BYTES))), range).toBe(true);
    }
    const whole = await get("/dust/file/spends", { "if-match": `"${etag}"` });
    expect([whole.status, whole.headers.get("content-range")]).toEqual([429, null]);
    expect(JSON.parse(Buffer.from(whole.bytes).toString("utf8"))).toMatchObject({ error: { code: "answer-too-large" } });
  });

  it("reads whole in ranges of at most the limit with one If-Match, from the file's start and from a returning wallet's chunk", async () => {
    const etag = etagOf("spends", first.file);
    const starts = spendIndexStarts((await get("/dust/file/spends-chunks", {})).bytes);
    // A first sync: from chunk 0, two ranges, the file's length from the first answer.
    const all = await readToEnd(get, "/dust/file/spends", 0, etag);
    expect(all.ranges).toEqual([
      [0, FILE_READ_BYTES - 1],
      [FILE_READ_BYTES, first.file.byteLength - 1],
    ]);
    expect(all.size).toBe(first.file.byteLength);
    expect(etagOf("spends", all.bytes)).toBe(etag);
    expect(decodeSpendChunks(all.bytes, 0)).toHaveLength(starts.length);
    // A returning wallet: the index from the count of chunks it holds, then the file from its chunk's start.
    for (const k of [1, starts.length - 3]) {
      const part = await get("/dust/file/spends-chunks", { range: `bytes=${8 * k}-` });
      expect(spendIndexStarts(part.bytes, k), `index from ${k}`).toEqual(starts.slice(k));
      const from = await readToEnd(get, "/dust/file/spends", starts[k]!, etag);
      expect(from.ranges.length, `ranges from chunk ${k}`).toBe(first.file.byteLength - starts[k]! > FILE_READ_BYTES ? 2 : 1);
      expect(Buffer.from(from.bytes).equals(Buffer.from(first.file.subarray(starts[k]!))), `bytes from chunk ${k}`).toBe(true);
      expect(decodeSpendChunks(from.bytes, k)[0]!.first, `chunk ${k}`).toBe(k * SPEND_CHUNK_ENTRIES);
    }
  });

  it("stops at 412 when the file moves on between two ranges", async () => {
    const etag = etagOf("spends", first.file);
    const asked: string[] = [];
    const movesOn: WalletGet = async (path, headers) => {
      const got = await get(path, headers);
      asked.push(headers.range!);
      served = moved;
      return got;
    };
    try {
      const stopped = await readToEnd(movesOn, "/dust/file/spends", 0, etag).catch((error: unknown) => error);
      expect(stopped).toBeInstanceOf(RangedReadStopped);
      expect([(stopped as RangedReadStopped).status, (stopped as RangedReadStopped).at]).toEqual([412, FILE_READ_BYTES]);
      expect(asked).toEqual([`bytes=0-${FILE_READ_BYTES - 1}`, `bytes=${FILE_READ_BYTES}-${2 * FILE_READ_BYTES - 1}`]);
    } finally {
      served = first;
    }
  });
});
