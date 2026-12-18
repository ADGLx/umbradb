/**
 * A route: one operation of a module's API, declared without naming a transport. A module gives the operation's name,
 * a zod schema of its input and one of its output, and a handler between them, and registers it from `on-start-api`
 * with `api.route(route)` (`ApiRegistry`, `./declaration.ts`). The core keeps the declaration and serves it: over HTTP
 * today (`../runner/route-http.ts`), and over any transport added later, with no change to the module.
 *
 * - **Area and name.** Every route names its area (`./area.ts`) and a lowerCamelCase name, unique within the area.
 *   `<area>.<name>` identifies the route on every transport; the module that serves it is no part of it.
 * - **Two sides.** A schema has a wire side, what a client sends and receives, and a handler side, what the handler
 *   works with. For most schemas they are the same (`z.int()`, `z.string()`). A zod codec gives them different types:
 *   `bigintText()` (`../helpers/bigint-text.ts`) is digits in a string on the wire and a `bigint` to the handler. The
 *   core reads the input with the schema (`z.decode`) and writes the output with it (`z.encode`).
 * - **The wire side is JSON:** what `z.toJSONSchema` can write, so every transport can carry the values and the core
 *   can describe the route. A bare `z.bigint()` or `z.date()` is refused at registration. A transform reads one way
 *   only, so it may be in an input and never in an output. Schemas are synchronous.
 * - **Logical types.** A schema states what the handler works with (`z.int()`, `z.boolean()`), never how a transport
 *   writes it. The transport converts: the HTTP adapter reads a `GET`'s parameters, which arrive as text, into the
 *   numbers and booleans the schema asks for.
 * - **The handler** gets the input as the schema read it and a {@link RouteContext}, and returns the output's handler
 *   side. The core checks the output against its schema before anything is sent, and sends what the schema wrote: a
 *   field the schema does not declare is left out (refused, with `z.strictObject`).
 * - **Bytes** (a hash, an address, a key) are text on both sides, `0x` and lowercase hex (`hexBytes()`): they are
 *   compared and looked up, not computed with. The context's `hash` is written so.
 * - **Errors.** A handler refuses a request by throwing a {@link RouteError}: a kind of {@link ROUTE_ERROR_KINDS},
 *   which each transport writes its own way (an HTTP status, an RPC code), the module's own code and a message. Any
 *   other error is a bug: the client is told nothing of it. A refusal whose HTTP answer the kind does not give (a 410,
 *   a 409 with `Retry-After`, a body of the module's own) carries an HTTP hint ({@link RouteErrorHttp}), as a route
 *   carries `http`: the HTTP adapter answers with it, and every other transport still writes the kind.
 * - **Writes.** A handler may queue writes to the module's tables declared `deterministic: false`
 *   ({@link RequestWrites}). They commit before the answer is sent.
 * - **`http`** says how the HTTP adapter serves the route: the method and the path under `/<area>`.
 * - **Binary routes** ({@link BinaryRoute}, `api.binaryRoute`) answer bytes instead of JSON, whole or a byte range
 *   (`../runner/route-binary.ts`).
 * - **Binary query routes** ({@link BinaryQueryRoute}, `api.binaryQueryRoute`) take a body of bytes by `POST`, up to a
 *   limit of their own, and answer bytes (`../runner/route-binary.ts`).
 */

import type { z } from "zod";
import type { Area } from "./area.js";
import type { ReadHandle, RequestWrites } from "../db/api.js";

/**
 * The kinds of a request a handler refuses. Each transport writes them its own way; the names are those of the RPC
 * status codes they correspond to.
 * - `invalid-argument`: the input is wrong whatever the chain holds.
 * - `not-found`: what the input names does not exist at the height read.
 * - `out-of-range`: the input is past what exists (a height above the committed one, a page after the last).
 * - `failed-precondition`: the request cannot be answered in the state the module is in.
 * - `resource-exhausted`: the request asks for more than the route gives at once.
 * - `unimplemented`: the route does not do what this input asks.
 * - `unavailable`: the route cannot answer now and may later.
 */
export const ROUTE_ERROR_KINDS = Object.freeze([
  "invalid-argument",
  "not-found",
  "out-of-range",
  "failed-precondition",
  "resource-exhausted",
  "unimplemented",
  "unavailable",
] as const);

/** A kind of {@link ROUTE_ERROR_KINDS}. */
export type RouteErrorKind = (typeof ROUTE_ERROR_KINDS)[number];

/**
 * How the HTTP adapter answers a {@link RouteError} whose kind's status and envelope are not the answer: the status,
 * headers added to the core's, and a JSON body sent in place of the envelope `{ "error": { "code", "message" } }`.
 */
export interface RouteErrorHttp {
  /** An integer from 400 to 599, sent in place of the kind's status. */
  readonly status: number;
  /**
   * Headers added to the answer (`Retry-After`): names in lowercase once given, values text HTTP carries; none of those
   * the core writes on an answer itself ({@link CORE_HEADER_NAMES}, `x-umbra-…`) or that change how it is carried
   * ({@link CARRIAGE_HEADER_NAMES}), and not `__proto__`.
   */
  readonly headers?: Readonly<Record<string, string>>;
  /** A JSON value sent in place of the envelope; the envelope with the hint's status without it. Never the input's. */
  readonly body?: unknown;
}

/**
 * The headers the core writes on an answer itself, Node.js's `Date` and `Keep-Alive` included, which a
 * {@link RouteErrorHttp} may not set; `x-umbra-…` too.
 */
export const CORE_HEADER_NAMES: ReadonlySet<string> = new Set([
  "accept-ranges",
  "cache-control",
  "connection",
  "content-length",
  "content-range",
  "content-security-policy",
  "content-type",
  "date",
  "etag",
  "keep-alive",
  "referrer-policy",
  "transfer-encoding",
  "x-content-type-options",
]);

/**
 * The headers that change how an answer is carried or its body read, which a {@link RouteErrorHttp} may not set either:
 * a refusal's body is plain JSON, sent as the core frames it.
 */
export const CARRIAGE_HEADER_NAMES: ReadonlySet<string> = new Set(["content-encoding", "te", "trailer", "upgrade"]);

/** A header's name (RFC 9110 §5.1, a token) and value (tabs, visible ASCII and obs-text), as Node.js checks them. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** `http` checked and frozen, its header names in lowercase; throws a `TypeError` for a hint that is none. */
function checkHttp(http: unknown): RouteErrorHttp {
  if (!isPlainObject(http)) throw new TypeError("a RouteError's http is { status, headers?, body? }");
  const { status, headers, body } = http;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599) {
    throw new TypeError("a RouteError's http status is an integer from 400 to 599");
  }
  const named: Record<string, string> = {};
  if (headers !== undefined) {
    if (!isPlainObject(headers)) throw new TypeError("a RouteError's http headers are names and text values HTTP carries");
    for (const [name, value] of Object.entries(headers)) {
      if (!HEADER_NAME.test(name) || typeof value !== "string" || !HEADER_VALUE.test(value)) {
        throw new TypeError("a RouteError's http headers are names and text values HTTP carries");
      }
      const lower = name.toLowerCase();
      // An own `__proto__` (headers parsed from JSON) would be dropped by the assignment below, not set.
      if (lower === "__proto__") throw new TypeError("a RouteError's http headers may not name __proto__");
      if (CORE_HEADER_NAMES.has(lower) || lower.startsWith("x-umbra-")) {
        throw new TypeError(`a RouteError's http headers may not set ${lower}, which the core writes`);
      }
      if (CARRIAGE_HEADER_NAMES.has(lower)) {
        throw new TypeError(`a RouteError's http headers may not set ${lower}, which changes how the answer is carried`);
      }
      if (Object.hasOwn(named, lower)) throw new TypeError(`a RouteError's http headers names ${lower} twice`);
      named[lower] = value;
    }
  }
  return Object.freeze({ status, headers: Object.freeze(named), ...(body === undefined ? {} : { body }) });
}

/** A request a handler refuses: its kind, the module's code for it and a message that never echoes the input. */
export class RouteError extends Error {
  override readonly name = "RouteError";
  readonly kind: RouteErrorKind;
  /** The module's own code, as a client matches it: `no-block`. */
  readonly code: string;
  /** The HTTP adapter's hint, when the kind's status and envelope are not the answer (see the module comment). */
  readonly http?: RouteErrorHttp;

  constructor(kind: RouteErrorKind, code: string, message: string, options?: { readonly http?: RouteErrorHttp }) {
    super(message);
    if (!ROUTE_ERROR_KINDS.includes(kind)) {
      throw new TypeError(`a RouteError's kind is one of ${ROUTE_ERROR_KINDS.join(", ")}, not ${JSON.stringify(kind)}`);
    }
    if (typeof code !== "string" || code === "") throw new TypeError("a RouteError's code is a non-empty string");
    if (options !== undefined && !isPlainObject(options)) throw new TypeError("a RouteError's options are { http? }");
    this.kind = kind;
    this.code = code;
    if (options?.http !== undefined) this.http = checkHttp(options.http);
  }
}

/** An `invalid-argument` with the code `invalid-request`, the module API's own code for a request it cannot answer as sent. */
export const invalidRequest = (message: string): RouteError => new RouteError("invalid-argument", "invalid-request", message);

/** The most heights one answer of a range covers, unless the core entry's `apiRangeHeights` sets it. */
export const DEFAULT_RANGE_HEIGHTS = 1_000;
/** The size after which an answer of a range stops, in bytes, unless the core entry's `apiRangeBytes` sets it. */
export const DEFAULT_RANGE_BYTES = 16_777_216;
/** The smallest `apiRangeBytes` the core takes: an answer of a range is never cut below 64 KiB. */
export const MIN_RANGE_BYTES = 65_536;

/**
 * How much one answer of a route that serves a range of heights may hold, set by the operator in the core entry
 * (`apiRangeHeights`, `apiRangeBytes`). A route takes both from its context and holds no number of its own for either.
 */
export interface RangeBounds {
  /** The most heights one answer covers: an integer of at least 1. */
  readonly heights: number;
  /**
   * The size after which an answer stops: the route ends its answer after the item (a block) with which the UTF-8
   * length of what it wrote reaches this many bytes, and always gives at least one item. An integer of at least
   * {@link MIN_RANGE_BYTES}.
   */
  readonly bytes: number;
}

/** The bounds of a range at the core's defaults. */
export const DEFAULT_RANGE_BOUNDS: RangeBounds = Object.freeze({ heights: DEFAULT_RANGE_HEIGHTS, bytes: DEFAULT_RANGE_BYTES });

/** What a handler is given beside its input. */
export interface RouteContext extends RequestWrites {
  /** The request's read, at one committed height. */
  readonly read: ReadHandle;
  /** The committed height the answer is read at. A handler never runs before block S commits. */
  readonly height: bigint;
  /** That block's hash, as bytes are written in a route: `0x` and lowercase hex. */
  readonly hash: string;
  /** The core's bounds on an answer that covers a range of heights ({@link RangeBounds}). */
  readonly range: RangeBounds;
}

/** How the HTTP adapter serves a route: the method, and the path under `/<area>` (`/blocks/:height`). */
export interface RouteHttp {
  readonly method: "GET" | "POST";
  readonly path: string;
}

/** A route (see the module comment). */
export interface Route<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  readonly area: Area;
  /** lowerCamelCase, unique within the area. */
  readonly name: string;
  /** One sentence a description of the API may show. */
  readonly description?: string;
  readonly input: I;
  readonly output: O;
  readonly http: RouteHttp;
  /** A property, not a method, so that a handler must take every input its schema reads. */
  readonly handle: (input: z.output<I>, context: RouteContext) => Promise<z.output<O>>;
}

/** A route of any schemas, as the core holds one. */
// biome-ignore lint/suspicious/noExplicitAny: the schemas of a registered route are not known where it is held
export type AnyRoute = Route<any, any>;

/** {@link Route}, typed by its schemas: `defineRoute({ area, name, input, output, http, handle })`. */
export const defineRoute = <I extends z.ZodType, O extends z.ZodType>(route: Route<I, O>): Route<I, O> => route;

/**
 * What a binary route answers with. The core reads only the part a request asks for, so `read` may fetch lazily; it
 * is called only while the request runs, inside its read.
 */
export interface BinaryFile {
  /** The answer's `Content-Type`. */
  readonly contentType: string;
  /** The file's length in bytes. */
  readonly size: number;
  /**
   * A strong validator, sent quoted as the `ETag` and compared with `If-Match`, `If-None-Match` and `If-Range`: equal
   * only for equal bytes. Visible ASCII but `"`.
   */
  readonly etag?: string;
  /** Bytes `start` to `end` (exclusive), `0 <= start < end <= size`. */
  readonly read: (start: number, end: number) => Promise<Uint8Array>;
}

/**
 * A binary route: a {@link Route} whose answer is a {@link BinaryFile}, all of it or the byte range a request names
 * (`Range`, or the `range` parameter, which its input may not declare). Always a `GET`.
 */
export interface BinaryRoute<I extends z.ZodType = z.ZodType> {
  readonly area: Area;
  readonly name: string;
  readonly description?: string;
  readonly input: I;
  readonly http: RouteHttp & { readonly method: "GET" };
  /** The media type its files have, for the API's description (`image/png`); not checked against an answer's. */
  readonly contentType?: string;
  /**
   * The most bytes one answer carries. One range of more is answered with its first `maxAnswerBytes` bytes; the whole
   * file over it is refused, so a client asks for a range. 1 MiB by default.
   */
  readonly maxAnswerBytes?: number;
  readonly handle: (input: z.output<I>, context: RouteContext) => Promise<BinaryFile>;
}

/** A binary route of any input, as the core holds one. */
// biome-ignore lint/suspicious/noExplicitAny: the schema of a registered route is not known where it is held
export type AnyBinaryRoute = BinaryRoute<any>;

/** {@link BinaryRoute}, typed by its input: `defineBinaryRoute({ area, name, input, http, handle })`. */
export const defineBinaryRoute = <I extends z.ZodType>(route: BinaryRoute<I>): BinaryRoute<I> => route;

/**
 * A binary query route: a route whose request is a body of bytes sent by `POST` (a query too large or too binary for
 * parameters), answered with a {@link BinaryFile}, sent whole.
 *
 * - **Input** is the path's and the query's parameters, read as a `GET`'s are (`/:height/query/paths` works), so it is
 *   an object of text, numbers and booleans. The body is not in it.
 * - **The body** reaches the handler as a `Uint8Array` of its own, exactly the bytes sent: never decoded, never parsed,
 *   empty when there are none. Its `Content-Type` is not read.
 * - **Its limit**, `maxRequestBytes`, replaces the listener's (1 MiB) for this route. A route declares at most 16 MiB
 *   of body and 64 MiB of answer (`maxAnswerBytes`); more is refused at registration. A body above the limit is
 *   refused 413 `request-too-large` without calling the handler, the moment the bytes that arrive pass it. A body of
 *   that size is held in memory, once, while its request runs.
 * - **The answer** is sent whole, with its `Content-Type` and `Content-Length`; neither a `Range` nor a precondition is
 *   read on a `POST`. One over `maxAnswerBytes` is refused as a binary route's whole file is (429 `answer-too-large`).
 */
export interface BinaryQueryRoute<I extends z.ZodType = z.ZodType> {
  readonly area: Area;
  readonly name: string;
  readonly description?: string;
  readonly input: I;
  readonly http: RouteHttp & { readonly method: "POST" };
  /**
   * The largest body the route takes, in bytes: a positive integer, at most 16 MiB (refused above it at registration).
   * The listener's limit, 1 MiB, without it.
   */
  readonly maxRequestBytes?: number;
  /** The most bytes one answer carries: at most 64 MiB (refused above it at registration). 1 MiB by default. */
  readonly maxAnswerBytes?: number;
  readonly handle: (input: z.output<I>, body: Uint8Array, context: RouteContext) => Promise<BinaryFile>;
}

/** A binary query route of any input, as the core holds one. */
// biome-ignore lint/suspicious/noExplicitAny: the schema of a registered route is not known where it is held
export type AnyBinaryQueryRoute = BinaryQueryRoute<any>;

/** {@link BinaryQueryRoute}, typed by its input: `defineBinaryQueryRoute({ area, name, input, http, maxRequestBytes, handle })`. */
export const defineBinaryQueryRoute = <I extends z.ZodType>(route: BinaryQueryRoute<I>): BinaryQueryRoute<I> => route;

/** `bytes` held in memory as a {@link BinaryFile}. */
export const binaryData = (bytes: Uint8Array, contentType: string, etag?: string): BinaryFile => ({
  contentType,
  size: bytes.byteLength,
  ...(etag === undefined ? {} : { etag }),
  read: async (start, end) => bytes.subarray(start, end),
});
