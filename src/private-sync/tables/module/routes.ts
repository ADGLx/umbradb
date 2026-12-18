/**
 * A sync module's manifest and file routes, beside the query and masks routes of `../routes.ts`. Objects that fit the
 * core's binary route by shape (`BinaryRoute`); each takes the module's state once ({@link PublishedState}) and turns a
 * refusal into the core's error with the caller's function, as `../routes.ts` does; the module adds its area:
 *
 *     api.binaryRoute({ ...manifestRoute(core, toError), area: SHIELDED_AREA });
 *     api.binaryRoute({ ...heightManifestRoute(core, toError), area: SHIELDED_AREA });
 *     api.binaryRoute({ ...fileRoute(core, toError), area: SHIELDED_AREA });
 *     api.binaryRoute({ ...heightFileRoute(core, toError), area: SHIELDED_AREA });
 *
 * - `GET /<area>/manifest`: the latest manifest's canonical bytes, `application/json`, with their SHA-256 as `ETag`;
 *   `503 not-ready` before the first publication.
 * - `GET /<area>/<height>/manifest`: that height's manifest, while the height is in the window, its bytes as they were
 *   published. The height's refusals are the query route's (`resolveHeight`): `not-ready`, `chain-changed` (only with
 *   the optional `genesis` parameter, which a wallet sends once it knows its chain), `era-changed` (Dust),
 *   `height-gone`, `height-ahead`.
 * - `GET /<area>/file/<name>`: a present name's file at the latest height, whole or by `Range`, at most
 *   {@link FILE_READ_BYTES} an answer (the core's `maxAnswerBytes`: a wallet reads in ranges), with its `etag` as
 *   `ETag` (`../files/etag.ts`: the content hash with the latest manifest's genesis, era and module, and the file's
 *   name), so an `If-Match` of an earlier state is `412`; 404 in the core's envelope for a name not in the manifest,
 *   `503 not-ready` before the first publication. A file that comes with a name (`spends-chunks` with `spends`,
 *   `./names.ts`) is served while its name is present, from the same publication.
 * - `GET /<area>/<height>/file/<name>`: the file as it was published at that height of the window, whole or by
 *   `Range`, at most {@link FILE_READ_BYTES} an answer, with that height's size and `etag` (the one that height's
 *   manifest names; `spends-chunks`'s of its bytes at that height), so a wallet reads every file as of one height. The
 *   height's refusals are the height manifest's (with the optional `genesis`); then `404` for a name that height's
 *   manifest does not hold; then `410 file-changed` for a file rewritten since that height (`spends`,
 *   `generation-paths` once a block changed it), whose bytes of it are not kept: the body names the latest height. An
 *   append-only file is served at every height of the window, that height's bytes being a prefix of the file. The
 *   answer's `X-Umbra-Height` is the core's: the committed height of the read it is answered in, not the path's.
 *
 * Every route takes no key and no position: what it answers depends on the path, the range and the tag alone.
 */

import { z } from "zod";

import { manifestNames } from "../manifest.js";
import { SECOND_FILES } from "./names.js";
import { fileChanged, notReady, type RouteRefusal, RouteRefused, resolveHeight } from "../refusals.js";
import type { ServedBytes, ToError } from "../routes.js";
import type { PublishedState } from "./sync-module.js";

/** The most bytes one answer of `file/<name>` carries: a constant of the format, which the client document states. */
export const FILE_READ_BYTES = 8 * 1024 * 1024;

/** The manifest's content type. */
export const MANIFEST_CONTENT_TYPE = "application/json";

/** What the routes read the module's state from. */
export interface PublishedSource {
  published(): PublishedState;
}

/** A route's answer as the core's `BinaryFile`, with its `ETag`. */
export interface TaggedBytes extends ServedBytes {
  readonly etag: string;
}

const bytesOf = (bytes: Uint8Array, contentType: string, etag: string): TaggedBytes =>
  Object.freeze({ contentType, size: bytes.byteLength, etag, read: async (start: number, end: number) => bytes.subarray(start, end) });

const genesis = z
  .string()
  .regex(/^[0-9a-f]{64}$/, "64 lower-case hex digits")
  .optional()
  .describe("The genesis hash the wallet's files are of, if it has some; another than the server's is 410 chain-changed.");

/** The latest manifest route's input: none. */
export const MANIFEST_INPUT = z.object({});
/** A height's manifest route's input. */
export const HEIGHT_MANIFEST_INPUT = z.object({
  height: z.int().min(0).describe("A height of the window."),
  genesis,
});
/** A height's file route's input. */
export const HEIGHT_FILE_INPUT = z.object({
  height: z.int().min(0).describe("A height of the window: the file as it was published at that height."),
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a name of the manifest")
    .describe("A name of that height's manifest (commitments, nullifiers, paths, date-map; spends, first-coins, …), or spends-chunks"),
  genesis,
});
/** The file route's input. */
export const FILE_INPUT = z.object({
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a name of the manifest")
    .describe("A name of the manifest (commitments, nullifiers, paths, date-map; spends, first-coins, …), or spends-chunks"),
});

/** A binary route of the core, by shape. */
export interface ModuleBinaryRoute<I extends z.ZodType> {
  readonly name: string;
  readonly description: string;
  readonly input: I;
  readonly http: { readonly method: "GET"; readonly path: string };
  readonly maxAnswerBytes?: number;
  readonly handle: (input: z.output<I>) => Promise<TaggedBytes>;
}

/** `GET /manifest`. */
export function manifestRoute(source: PublishedSource, toError: ToError): ModuleBinaryRoute<typeof MANIFEST_INPUT> {
  return Object.freeze({
    name: "manifest",
    description: "The latest manifest: the height served, its files' sizes and tags, and its tables' shapes.",
    input: MANIFEST_INPUT,
    http: Object.freeze({ method: "GET", path: "/manifest" }),
    handle: async (): Promise<TaggedBytes> => {
      const state = source.published();
      if (state.latest === undefined) throw toError(notReady(state.served));
      return bytesOf(state.latest.bytes, MANIFEST_CONTENT_TYPE, state.latest.etag);
    },
  });
}

/** `GET /:height/manifest`. */
export function heightManifestRoute(source: PublishedSource, toError: ToError): ModuleBinaryRoute<typeof HEIGHT_MANIFEST_INPUT> {
  return Object.freeze({
    name: "heightManifest",
    description: "The manifest of a height of the window, as it was published.",
    input: HEIGHT_MANIFEST_INPUT,
    http: Object.freeze({ method: "GET", path: "/:height/manifest" }),
    handle: async (input: z.output<typeof HEIGHT_MANIFEST_INPUT>): Promise<TaggedBytes> => {
      const state = source.published();
      try {
        resolveHeight(state.served, { height: input.height, ...(input.genesis === undefined ? {} : { genesis: input.genesis }) });
      } catch (error) {
        if (error instanceof RouteRefused) throw toError(error.refusal);
        throw error;
      }
      const published = state.manifestAt(input.height);
      if (published === undefined) throw new Error(`${state.served.module} has no manifest bytes of height ${input.height}, inside its window`);
      return bytesOf(published.bytes, MANIFEST_CONTENT_TYPE, published.etag);
    },
  });
}

/** The 404 of a file not served, in the core's envelope: at the latest height, or at the height the path names. */
function fileNotFound(at: "latest" | "height" = "latest"): RouteRefusal {
  const message = `this module serves no file of that name at ${at === "latest" ? "its latest height" : "that height"}`;
  return Object.freeze({ status: 404, code: "not-found", kind: "not-found", message, headers: Object.freeze({}) });
}

/** `GET /file/:name`. */
export function fileRoute(source: PublishedSource, toError: ToError): ModuleBinaryRoute<typeof FILE_INPUT> {
  return Object.freeze({
    name: "file",
    description: `A file of the latest manifest, whole or by Range, at most ${FILE_READ_BYTES} bytes an answer; its ETag is the file's etag, a SHA-256 of the chain's genesis, the ledger era, the module, the file's name and the SHA-256 of the file's current bytes, which for a name's own file is the manifest's etag.`,
    input: FILE_INPUT,
    http: Object.freeze({ method: "GET", path: "/file/:name" }),
    maxAnswerBytes: FILE_READ_BYTES,
    handle: async (input: z.output<typeof FILE_INPUT>): Promise<TaggedBytes> => {
      const state = source.published();
      if (state.latest === undefined) throw toError(notReady(state.served));
      const module = state.served.module;
      const known = manifestNames(module).some((d) => d.name === input.name) || Object.hasOwn(SECOND_FILES[module], input.name);
      const file = known ? state.file(input.name) : undefined;
      if (file === undefined) throw toError(fileNotFound());
      return Object.freeze({ contentType: file.contentType, size: file.size, etag: file.etag, read: file.read });
    },
  });
}

/** `GET /:height/file/:name`. */
export function heightFileRoute(source: PublishedSource, toError: ToError): ModuleBinaryRoute<typeof HEIGHT_FILE_INPUT> {
  return Object.freeze({
    name: "heightFile",
    description: `A file as it was published at a height of the window, whole or by Range, at most ${FILE_READ_BYTES} bytes an answer; its size and ETag are that height's, the ETag the etag that height's manifest names. The height's refusals are the height manifest's; a file rewritten since that height (spends, generation-paths), whose bytes of it are not kept, is 410 file-changed, naming the latest height.`,
    input: HEIGHT_FILE_INPUT,
    http: Object.freeze({ method: "GET", path: "/:height/file/:name" }),
    maxAnswerBytes: FILE_READ_BYTES,
    handle: async (input: z.output<typeof HEIGHT_FILE_INPUT>): Promise<TaggedBytes> => {
      const state = source.published();
      try {
        resolveHeight(state.served, { height: input.height, ...(input.genesis === undefined ? {} : { genesis: input.genesis }) });
      } catch (error) {
        if (error instanceof RouteRefused) throw toError(error.refusal);
        throw error;
      }
      const module = state.served.module;
      const known = manifestNames(module).some((d) => d.name === input.name) || Object.hasOwn(SECOND_FILES[module], input.name);
      const at = known ? state.fileAt(input.name, input.height) : undefined;
      if (at === undefined) throw toError(fileNotFound("height"));
      if ("changed" in at) throw toError(fileChanged(state.served));
      const { file } = at;
      return Object.freeze({ contentType: file.contentType, size: file.size, etag: file.etag, read: file.read });
    },
  });
}
