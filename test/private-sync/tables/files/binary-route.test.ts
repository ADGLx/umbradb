import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import type { ReadHandle } from "../../../../src/db/api.js";
import { defineArea } from "../../../../src/modules/area.js";
import { type BinaryFile, defineBinaryRoute } from "../../../../src/modules/route.js";
import { type ApiRequest, type ApiResponse, ApiRoutes, ModuleApi } from "../../../../src/runner/module-api.js";
import {
  AppendOnlyFile,
  type FileIo,
  type FileSnapshot,
  fileEtag,
  InPlaceFile,
  type PublicFile,
  RewrittenTailFile,
} from "../../../../src/private-sync/tables/files/index.js";
import { heldIo, seeded, tempDir } from "./helpers.js";

/**
 * The public files served through the core's binary route (`api.binaryRoute`, the module API without a listener):
 * each class's object, and each snapshot, is a `BinaryFile` with no `ETag`; a snapshot served with its file's `etag`,
 * as a sync module serves it, is read by `Range` with `If-Match`.
 */

// Each class, and each snapshot, is accepted where the core's BinaryFile is expected: checked by the type checker.
type Fits<T extends BinaryFile> = T;
export type PublicFilesAreBinaryFiles = [Fits<AppendOnlyFile>, Fits<RewrittenTailFile>, Fits<InPlaceFile>, Fits<FileSnapshot>, Fits<PublicFile>];

let temp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  temp = await tempDir();
});
afterEach(async () => {
  await temp.remove();
});

/** A module `m` whose route `GET /m/file` answers what `answer` gives, over a stand-in database at height 7. */
function serve(answer: () => BinaryFile) {
  const routes = new ApiRoutes();
  const registration = routes.open("m");
  registration.registry.binaryRoute(defineBinaryRoute({ area: defineArea({ name: "m" }), name: "file", input: z.object({}), http: { method: "GET", path: "/file" }, handle: async () => answer() }));
  registration.close();
  routes.check();
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  const errors: unknown[] = [];
  const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 10_000, onError: (error) => void errors.push(error) });
  return { api, errors };
}

const get = (headers: ApiRequest["headers"]): ApiRequest => ({ method: "GET", path: "/m/file", query: [], headers });
const errorOf = (response: ApiResponse) => [response.status, JSON.parse(response.body as string).error.code];

/** A snapshot as a sync module serves it: with the `etag` of a file `name` of a test chain. */
const tagged = (name: string, snapshot: FileSnapshot): BinaryFile => ({ ...snapshot, etag: etagOf(name, snapshot.contentHash) });
const etagOf = (name: string, contentHash: string): string => fileEtag({ genesis: "ab".repeat(32), era: 0, module: "mod-dust", name }, contentHash);

const random = seeded(23);
const bytesOf = (length: number) => random.bytes(length);

/** Each class: a file with a first block, and a next block. */
const CLASSES = [
  {
    title: "AppendOnlyFile",
    open: (dir: string, io?: FileIo) => AppendOnlyFile.open(dir, "commitments", io === undefined ? {} : { io }),
    first: (file: PublicFile, bytes: Uint8Array) => (file as AppendOnlyFile).append(1, bytes),
    next: (file: PublicFile, bytes: Uint8Array) => (file as AppendOnlyFile).append(2, bytes),
    held: false,
  },
  {
    title: "RewrittenTailFile",
    open: (dir: string, io?: FileIo) => RewrittenTailFile.open(dir, "spends", io === undefined ? {} : { io }),
    first: (file: PublicFile, bytes: Uint8Array) => (file as RewrittenTailFile).rewriteTail(1, bytes, 60),
    next: (file: PublicFile, bytes: Uint8Array) => (file as RewrittenTailFile).rewriteTail(2, bytes, 60 + 30),
    held: true,
  },
  {
    title: "InPlaceFile",
    open: (dir: string, io?: FileIo) => InPlaceFile.open(dir, "generation-paths", io === undefined ? {} : { io }),
    first: (file: PublicFile, bytes: Uint8Array) => (file as InPlaceFile).write(1, [{ offset: 0, bytes }]),
    next: (file: PublicFile, bytes: Uint8Array) => (file as InPlaceFile).write(2, [{ offset: 0, bytes }]),
    held: false,
  },
] as const;

describe.each(CLASSES)("$title through a binary route", (kind) => {
  it("answers a range with If-Match 206 and the bytes, 412 once the file moved on, 416 past the end", async () => {
    const file = await kind.open(temp.dir);
    const first = bytesOf(100);
    const etag = etagOf(file.name, (await kind.first(file, first)).contentHash);
    const { api, errors } = serve(() => tagged(file.name, file.snapshot()));

    const part = await api.answer(get({ range: "bytes=55-69", ifMatch: `"${etag}"` }));
    expect([part.status, part.headers.etag, part.headers["content-range"], part.headers["content-type"]]).toEqual([206, `"${etag}"`, "bytes 55-69/100", "application/octet-stream"]);
    expect(part.body).toEqual(first.subarray(55, 70));

    const past = await api.answer(get({ range: "bytes=100-", ifMatch: `"${etag}"` }));
    expect([...errorOf(past), past.headers["content-range"]]).toEqual([416, "range-not-satisfiable", "bytes */100"]);

    const moved = etagOf(file.name, (await kind.next(file, bytesOf(50))).contentHash);
    const stale = await api.answer(get({ range: "bytes=0-9", ifMatch: `"${etag}"` }));
    expect([...errorOf(stale), stale.headers.etag]).toEqual([412, "precondition-failed", `"${moved}"`]);
    const fresh = await api.answer(get({ range: "bytes=0-9", ifMatch: `"${moved}"` }));
    expect(fresh.status).toBe(206);
    expect(errors).toEqual([]);
    await file.close();
  });

  it("serves the file object itself, a BinaryFile of its current state with no ETag", async () => {
    const file = await kind.open(temp.dir);
    const first = bytesOf(100);
    await kind.first(file, first);
    const { api } = serve(() => file);
    const whole = await api.answer(get({}));
    expect([whole.status, whole.headers.etag, whole.body]).toEqual([200, undefined, first]);
    const { read } = file;
    expect(await read(10, 20)).toEqual(first.subarray(10, 20));
    await file.close();
  });
});

// The file changed in place reads from memory, so nothing holds its read; a snapshot keeps its bytes instead
// (`consistency.test.ts`). An append-only file's bytes below a state's size never change, so a read held across an
// append cannot mix two states; what its snapshot fixes, its size and content hash, is checked in `consistency.test.ts`.
describe.each(CLASSES.filter((kind) => kind.held))("$title through a binary route, a block landing during the read", (kind) => {
  it("a block written between the If-Match check and the read: 206 with the bytes and ETag of the state checked", async () => {
    const io = heldIo();
    const file = await kind.open(temp.dir, io);
    const first = bytesOf(100);
    const etag = etagOf(file.name, (await kind.first(file, first)).contentHash);
    const { api } = serve(() => tagged(file.name, file.snapshot()));
    io.hold();
    const answering = api.answer(get({ range: "bytes=20-79", ifMatch: `"${etag}"` }));
    for (let turn = 0; io.waiting === 0; turn += 1) {
      if (turn > 1_000) throw new Error("the route's read was not held");
      await new Promise((done) => setImmediate(done));
    }
    const moved = etagOf(file.name, (await kind.next(file, bytesOf(70))).contentHash);
    expect(moved).not.toBe(etag);
    io.release();
    const answered = await answering;
    expect([answered.status, answered.headers.etag, answered.headers["content-range"]]).toEqual([206, `"${etag}"`, "bytes 20-79/100"]);
    expect(answered.body).toEqual(first.subarray(20, 80));
    await file.close();
  });
});
