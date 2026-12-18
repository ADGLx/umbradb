/**
 * Binary routes over HTTP (`../modules/route.ts`): a `GET` whose handler gives a `BinaryFile`, answered whole (200) or
 * as the one byte range asked for (206, `Content-Range`). The range comes from the `Range` header or the `range`
 * parameter (`0-499`, `500-`, `-500`; `bytes=` optional), and `If-Match` from its header or the `ifMatch` parameter
 * (`*`, `"9f2c…", "41ab…"`, or one tag bare: `9f2c…`); each from a header or its parameter, never both, so a transport
 * without headers can send them. `If-None-Match` and `If-Range` come from their headers only. Input, errors and the one
 * height are a JSON route's (`./route-http.ts`).
 *
 * - An unreadable or non-`bytes` `Range` header is ignored, as RFC 9110 §14.2 allows. An unreadable `If-Match` header
 *   never passes (412), an unreadable `If-None-Match` never matches (the file is sent) and an unreadable `If-Range`
 *   never passes (the whole file is sent): none gives a client part of a version it did not name. An unreadable
 *   parameter is 400 `invalid-request`, as any input.
 * - Several ranges are answered whole (no `multipart/byteranges`), unless none is satisfiable.
 * - A range none of whose bytes exist is 416 `range-not-satisfiable`, its `Content-Range` giving the size.
 * - One range of more than the route's `maxAnswerBytes` is answered 206 with its first `maxAnswerBytes` bytes, its
 *   `Content-Range` naming the bytes sent (RFC 9110 §15.3.7): the client asks again from the byte after the last. A
 *   whole answer over the limit (no range, or several) is refused `resource-exhausted` (429): the client asks for a
 *   range.
 *
 * **Preconditions**, in RFC 9110 §13.2.2's order:
 * 1. The answer without them comes first: one that is not 2xx (a 416, a refusal for size, the handler's error) is
 *    sent as it is, and no precondition is evaluated (§13.2.1).
 * 2. An `If-Match` the file's `ETag` fails, compared strongly, is 412 `precondition-failed`, so a client reading in
 *    parts never mixes two versions.
 * 3. An `If-None-Match` naming the file's `ETag`, compared weakly, or `*`, is 304 Not Modified: no body, with the
 *    `ETag`, `Cache-Control` and the chain-data headers a 200 would carry.
 * 4. A range sent with an `If-Range` that is not the file's `ETag` (a strong tag; a date or a weak tag never is) is
 *    ignored: the answer is the whole file, 200, refused for size as any whole answer over the limit.
 * 5. Otherwise the range, or the whole file.
 *
 * **Binary query routes** ({@link bindBinaryQueryRoute}): a `POST` whose body is bytes, answered with a `BinaryFile`
 * whole (200, its `Content-Type` and `Content-Length`; its `ETag` when it has one). The input is the path's and the
 * query's parameters, read as a `GET`'s. The module API gives the handler the body as a `Uint8Array`, the route's
 * `maxRequestBytes` being the limit the transports read it to (`./module-api.ts`). `Range` and the preconditions are
 * not read: a `POST` has no range, and its answer is made for its body. An answer over `maxAnswerBytes` is refused
 * 429. A route may declare at most {@link REQUEST_BYTES_CEILING} and {@link ANSWER_BYTES_CEILING}.
 */

import {
  type AnyBinaryQueryRoute,
  type AnyBinaryRoute,
  type BinaryFile,
  DEFAULT_RANGE_BOUNDS,
  invalidRequest,
  type RangeBounds,
  RouteError,
} from "../modules/route.js";
import {
  type ByteRangeSpec,
  type IfMatch,
  ifMatchPasses,
  ifNoneMatchMatches,
  ifRangePasses,
  parseByteRanges,
  parseIfMatch,
  parseIfNoneMatch,
  parseIfRange,
  type ResolvedRange,
  resolveByteRanges,
} from "./byte-ranges.js";
import {
  type Answer,
  answer,
  answerAtView,
  type BoundInput,
  type BoundRoute,
  bindInput,
  JSON_HEADERS,
  type JsonSchema,
  type RouteEntry,
} from "./route-http.js";

/** The parameters a binary route reads its range and its `If-Match` from; its input may declare neither. */
export const RANGE_PARAMETER = "range";
export const IF_MATCH_PARAMETER = "ifMatch";

/** A binary route's `maxAnswerBytes` when it gives none: the module API's request body limit. */
export const DEFAULT_MAX_ANSWER_BYTES = 1_048_576;

/**
 * The most a binary query route may declare as `maxRequestBytes`: 16 MiB. A ceiling, not a default: a route declares
 * the size of its largest query, and one above this is refused at registration, so no route has a transport hold a body
 * of any size.
 */
export const REQUEST_BYTES_CEILING = 16_777_216;

/** The most a binary query route may declare as `maxAnswerBytes`: 64 MiB, refused above it as {@link REQUEST_BYTES_CEILING}. */
export const ANSWER_BYTES_CEILING = 67_108_864;

/** The catalog's description of the core's parameters and of a binary answer. */
const RANGE_SCHEMA: JsonSchema = Object.freeze({
  type: "string",
  description: "A byte range, as the Range header writes one: 0-499, 500- or -500 (bytes= optional). May be sent as the Range header instead, not both.",
});
const IF_MATCH_SCHEMA: JsonSchema = Object.freeze({
  type: "string",
  description: 'Answer only if the file\'s ETag is one of these, as the If-Match header writes them: *, "9f2c…", "41ab…" (or 9f2c… bare). May be sent as the If-Match header instead, not both.',
});
const BINARY_OUTPUT: JsonSchema = Object.freeze({ type: "string", contentEncoding: "binary" });
/** The catalog's description of a binary query route's body. */
const BINARY_BODY: JsonSchema = Object.freeze({ type: "string", contentEncoding: "binary" });

/** A media type: `type/subtype`, then any parameters (RFC 9110 §8.3.1). */
const MEDIA_TYPE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+(\s*;[\x20-\x7e]*)?$/;

/** An entity-tag's characters, `"` aside (RFC 9110 §8.8.3). */
const ETAG = /^[\x21\x23-\x7e]+$/;

/** A request for the whole file. */
const WHOLE: ResolvedRange = Object.freeze({ kind: "whole" });

/** The headers of every answer of a binary route but its content type. */
const { "content-type": _json, ...BINARY_HEADERS } = JSON_HEADERS;

/** `file` checked: what a handler gives that is no `BinaryFile` is a bug in the module. */
function checkFile(id: string, file: unknown): BinaryFile {
  const bug = (why: string) => new Error(`the binary route ${id} answered a file ${why}`);
  if (typeof file !== "object" || file === null) throw bug("that is no { contentType, size, read }");
  const { contentType, size, etag, read } = file as Partial<BinaryFile>;
  if (typeof contentType !== "string" || contentType === "") throw bug("whose contentType is not a non-empty string");
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw bug("whose size is not a non-negative safe integer");
  if (etag !== undefined && (typeof etag !== "string" || !ETAG.test(etag))) throw bug("whose etag is not visible ASCII without quotes");
  if (typeof read !== "function") throw bug("whose read is not a function");
  return file as BinaryFile;
}

/**
 * `given` (a route's `maxAnswerBytes` or `maxRequestBytes`) checked: a positive safe integer, and at most `ceiling` when
 * one is given (a binary query route's); `fallback` when undefined.
 */
function positiveLimit<T>(bound: BoundInput, name: string, given: unknown, fallback: T, ceiling?: number): number | T {
  if (given === undefined) return fallback;
  if (typeof given !== "number" || !Number.isSafeInteger(given) || given < 1) throw bound.refuse(`whose ${name} is not a positive safe integer`);
  if (ceiling !== undefined && given > ceiling) throw bound.refuse(`whose ${name} is above ${ceiling}, the most a binary query route may declare`);
  return given;
}

/** `parameter` or `header`, read with `parse`; throws the 400 for both at once or an unreadable parameter. */
function fromEither<T>(
  name: string,
  headerName: string,
  parameter: string | undefined,
  header: string | undefined,
  parse: (text: string, from: "header" | "parameter") => T | undefined,
  rule: string,
): T | undefined {
  if (parameter !== undefined && header !== undefined) throw invalidRequest(`input/${name}: send the ${headerName} header or the ${name} parameter, not both`);
  if (parameter === undefined) return header === undefined ? undefined : parse(header, "header");
  const parsed = parse(parameter, "parameter");
  if (parsed === undefined) throw invalidRequest(`input/${name}: ${rule}`);
  return parsed;
}

/** The range a request asks for: undefined for the whole file, as for an unreadable header. */
const requestedRanges = (parameter: string | undefined, header: string | undefined): ByteRangeSpec[] | undefined =>
  fromEither(RANGE_PARAMETER, "Range", parameter, header, (text, from) => parseByteRanges(text, from === "header" ? "required" : "optional"), "not a byte range (0-499, 500- or -500)");

/** The `If-Match` a request sends: undefined for none; an unreadable header names no tag, so it never passes. */
const requestedIfMatch = (parameter: string | undefined, header: string | undefined): IfMatch | undefined =>
  fromEither(
    IF_MATCH_PARAMETER,
    "If-Match",
    parameter,
    header,
    (text, from) => (from === "header" ? (parseIfMatch(text, "required") ?? []) : parseIfMatch(text, "optional")),
    'not an entity-tag list (*, "9f2c…", "41ab…" or 9f2c…)',
  );

/**
 * `route`, registered by `module`, checked and bound to HTTP (see the module comment). Throws a `TypeError` for a route
 * that cannot be served.
 */
export function bindBinaryRoute(module: string, route: AnyBinaryRoute, range: RangeBounds = DEFAULT_RANGE_BOUNDS): BoundRoute {
  const bound = bindInput(module, route);
  const { id, inputOf } = bound;
  const { handle } = route;
  if (bound.http.method !== "GET") throw bound.refuse("whose http method is POST: a binary route is a GET, as a byte range is (RFC 9110 §14.2)");
  if ((route as { readonly maxRequestBytes?: unknown }).maxRequestBytes !== undefined) {
    throw bound.refuse("whose maxRequestBytes a binary route does not take: a binary route is a GET, which has no body");
  }
  const properties = bound.input.properties as Record<string, unknown>;
  for (const name of [RANGE_PARAMETER, IF_MATCH_PARAMETER]) {
    if (Object.hasOwn(properties, name)) throw bound.refuse(`whose input declares ${name}, a parameter the core reads itself`);
  }
  const max = positiveLimit(bound, "maxAnswerBytes", route.maxAnswerBytes, DEFAULT_MAX_ANSWER_BYTES);
  const contentType: unknown = route.contentType;
  if (contentType !== undefined && (typeof contentType !== "string" || !MEDIA_TYPE.test(contentType))) {
    throw bound.refuse(`whose contentType is not a media type (type/subtype, then any parameters): ${JSON.stringify(contentType)}`);
  }
  const entry: RouteEntry = Object.freeze({
    module,
    area: bound.area,
    name: bound.name,
    id,
    ...(bound.description === undefined ? {} : { description: bound.description }),
    input: Object.freeze({ ...bound.input, properties: Object.freeze({ ...properties, [RANGE_PARAMETER]: RANGE_SCHEMA, [IF_MATCH_PARAMETER]: IF_MATCH_SCHEMA }) }),
    output: BINARY_OUTPUT,
    http: bound.http,
    kind: "binary",
    ...(contentType === undefined ? {} : { contentType }),
    route,
  });

  /** The refusal of a whole answer over the limit, `why` ending its message. */
  const tooLarge = (why = "ask for a range") => new RouteError("resource-exhausted", "answer-too-large", `this route answers at most ${max} bytes at once: ${why}`);

  const handler: BoundRoute["handler"] = (request, read, writes) =>
    answerAtView(read, writes, async (context, chainHeaders) => {
      const { [RANGE_PARAMETER]: rangeParameter, [IF_MATCH_PARAMETER]: ifMatchParameter, ...params } = request.params;
      const specs = requestedRanges(rangeParameter, request.headers?.range);
      const ifMatch = requestedIfMatch(ifMatchParameter, request.headers?.ifMatch);
      const { ifNoneMatch, ifRange } = request.headers ?? {};
      const file = checkFile(id, await handle.call(route, inputOf({ params, body: request.body }), context));
      const headers: Record<string, string> = { ...BINARY_HEADERS, ...chainHeaders, "accept-ranges": "bytes" };
      if (file.etag !== undefined) headers.etag = `"${file.etag}"`;

      // 1. The answer without preconditions: a 416 or a refusal for size is sent, and no precondition evaluated.
      const asked: ResolvedRange = specs === undefined ? WHOLE : resolveByteRanges(specs, file.size);
      if (asked.kind === "unsatisfiable") {
        return answer(416, { error: { code: "range-not-satisfiable", message: "no byte of the range is in the file" } }, { ...headers, "content-range": `bytes */${file.size}` });
      }
      if (asked.kind === "whole" && file.size > max) throw tooLarge();
      // 2. If-Match, compared strongly.
      if (ifMatch !== undefined && !ifMatchPasses(ifMatch, file.etag)) {
        return answer(412, { error: { code: "precondition-failed", message: "the file's ETag is not one If-Match names" } }, headers);
      }
      // 3. If-None-Match, compared weakly: an unreadable one matches nothing.
      const notModified = ifNoneMatch === undefined ? undefined : parseIfNoneMatch(ifNoneMatch);
      if (notModified !== undefined && ifNoneMatchMatches(notModified, file.etag)) return { status: 304, headers, body: new Uint8Array(0) } satisfies Answer;
      // 4. If-Range, on a range only: a range of another version is not served, the whole file is.
      const range = asked.kind === "part" && ifRange !== undefined && !ifRangePasses(parseIfRange(ifRange), file.etag) ? WHOLE : asked;
      if (range !== asked && file.size > max) throw tooLarge("If-Range is not the file's ETag, so the range is not served");
      // 5. The range, its first `max` bytes at most, or the whole file.
      const [start, end] = range.kind === "part" ? [range.start, Math.min(range.end, range.start + max)] : [0, file.size];
      const body = start === end ? new Uint8Array(0) : await file.read(start, end);
      if (!(body instanceof Uint8Array) || body.byteLength !== end - start) {
        throw new Error(`the binary route ${id}'s read(${start}, ${end}) gave ${body instanceof Uint8Array ? `${body.byteLength} bytes` : "no Uint8Array"}, not ${end - start} bytes`);
      }
      headers["content-type"] = file.contentType;
      if (range.kind === "whole") return { status: 200, headers, body } satisfies Answer;
      return { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end - 1}/${file.size}` }, body } satisfies Answer;
    }, range);
  return Object.freeze({ entry, handler });
}

/**
 * `route`, a binary query route registered by `module`, checked and bound to HTTP (see the module comment). Throws a
 * `TypeError` for a route that cannot be served.
 */
export function bindBinaryQueryRoute(module: string, route: AnyBinaryQueryRoute, range: RangeBounds = DEFAULT_RANGE_BOUNDS): BoundRoute {
  const bound = bindInput(module, route, "parameters");
  const { id, inputOf } = bound;
  const { handle } = route;
  if (bound.http.method !== "POST") throw bound.refuse("whose http method is GET: a binary query route is a POST, whose body is its query");
  const maxRequestBytes = positiveLimit(bound, "maxRequestBytes", route.maxRequestBytes, undefined, REQUEST_BYTES_CEILING);
  const max = positiveLimit(bound, "maxAnswerBytes", route.maxAnswerBytes, DEFAULT_MAX_ANSWER_BYTES, ANSWER_BYTES_CEILING);
  const entry: RouteEntry = Object.freeze({
    module,
    area: bound.area,
    name: bound.name,
    id,
    ...(bound.description === undefined ? {} : { description: bound.description }),
    input: bound.input,
    body: BINARY_BODY,
    ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
    output: BINARY_OUTPUT,
    http: bound.http,
    kind: "binary-query",
    route,
  });

  const handler: BoundRoute["handler"] = (request, read, writes) =>
    answerAtView(read, writes, async (context, chainHeaders) => {
      // The module API gives a binary query route its body as bytes, empty when there are none.
      const body = request.body instanceof Uint8Array ? request.body : new Uint8Array(0);
      const file = checkFile(id, await handle.call(route, inputOf({ params: request.params, body: undefined }), body, context));
      if (file.size > max) throw new RouteError("resource-exhausted", "answer-too-large", `this route answers at most ${max} bytes`);
      const bytes = file.size === 0 ? new Uint8Array(0) : await file.read(0, file.size);
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== file.size) {
        throw new Error(`the binary query route ${id}'s read(0, ${file.size}) gave ${bytes instanceof Uint8Array ? `${bytes.byteLength} bytes` : "no Uint8Array"}, not ${file.size} bytes`);
      }
      const headers: Record<string, string> = { ...BINARY_HEADERS, ...chainHeaders, "content-type": file.contentType, "content-length": String(file.size) };
      if (file.etag !== undefined) headers.etag = `"${file.etag}"`;
      return { status: 200, headers, body: bytes } satisfies Answer;
    }, range);
  return Object.freeze({ entry, handler });
}
