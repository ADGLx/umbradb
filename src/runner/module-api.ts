/**
 * The module API: what modules register in `on-start-api`, and how a request is answered. It has
 * no transport of its own, so the browser build can carry the same requests over `postMessage`; Node.js's HTTP and
 * WebSocket listener on `listen.api` is `./api-server.ts`.
 *
 * **Routes and raw handlers.** A module registers its API two ways. `registry.route(route)` gives the core a route
 * (`../modules/route.ts`): a named operation with schemas and no transport, which the core keeps
 * ({@link ApiRoutes.routes}) and serves over HTTP through `./route-http.ts`, under `/<area>`. `registry.http(…)`
 * gives a raw HTTP handler, for what is HTTP by nature (a GraphQL endpoint, a file): the module owns its path, its
 * status and its headers. `registry.binaryRoute(route)` gives a route that answers bytes, and
 * `registry.binaryQueryRoute(route)` one whose body is bytes too (`./route-binary.ts`). All end as HTTP routes here,
 * matched and answered alike. A handler gets the request's `Accept-Encoding`, `Range`, `If-Match`, `If-None-Match` and
 * `If-Range` only.
 *
 * **Registration.** {@link registerModuleApis} runs `on-start-api` once, at startup, after the process contexts are
 * sealed. It runs for the parts this process may run: those active in a range of the graph's `ranges`, the cursor's
 * included. A part whose revisions all ended below the cursor runs no point in this process and serves no API. The
 * callbacks run in the startup order, in series, each with its module's process context and a registry of its own,
 * closed when the callback ends ({@link ApiRoutes.open}). A malformed registration throws at the call, as does a route
 * id the module already registered. Once every `on-start-api` has run, startup refuses before anything listens with
 * `duplicate-api-route` for two registrations of one method and path (parameters' names aside), two routes of one id
 * or two topics of one id, naming both modules; and with `conflicting-api-area` for an area given two descriptions.
 *
 * **Paths.** `/` or `/` and segments, each a literal of `A–Z a–z 0–9 - . _ ~ ! $ & ' ( ) * + , ; = @` or a parameter
 * `:name`. A request's segments are percent-decoded before they are compared, and a literal segment wins over a
 * parameter, leftmost first. A handler's `params` holds the query's parameters (the first value of each) and the path's
 * (which win a name both have), in an object without a prototype.
 *
 * **A request** ({@link ModuleApi.answer}) gets one read of the latest committed height, and the handler runs inside it.
 * The read is bounded by `apiReadTimeoutMs` (`db.read(…, { timeoutMs })`, on PostgreSQL only). So on PGlite a
 * `db.read` from a handler fails with `nested-call` rather than waiting. What the handler queued to write
 * (`RequestWrites`) runs after the read ended, as PGlite runs no transaction inside a read, and the answer waits for
 * its commit (`../db/request-writes.ts`).
 *
 * **After the read.** A route's handler may leave its answer to finish once the read ended and its database session was
 * given back (`afterRead`, `../modules/route.ts`). That part is bounded by `apiFinishTimeoutMs`, counted from the end of
 * the read. Past it the answer is 504 `query-timeout`, the part's signal is aborted, and what was queued to write is
 * dropped. A raw handler's answer is made inside its read.
 *
 * **Middleware** (`../modules/middleware.ts`) runs before that read opens, in the route's order, once the request and
 * its input are read. A route without any answers as if there were none:
 * - an input the route's schema refuses runs no middleware: the route answers its 400;
 * - a middleware that returns lets the next one run, then the read open;
 * - a `RouteError` it throws is answered as a route's is, without the chain-data headers, and no read is opened;
 * - anything else it throws is 500 `internal-error`, reported to `onError`;
 * - once the request's `signal` is aborted (the client left), nothing more runs, the route included, and nothing is
 *   reported. A caller that gives no `signal` has one that is never aborted.
 *
 * **The next height.** A middleware can hold its request until the module serves a height (`untilHeight`), for
 * `apiNextHeightWaitMs` at most, holding no read (`./height-holds.ts`, one for each module API). A hold its middleware
 * did not wait out ends with the middleware, so a request keeps no place once its route runs. The height a module serves
 * is the one it gives with `registry.servedHeight(read)`, once in its `on-start-api`, `null` when `read` throws
 * or gives no height; a module that gives none serves the topic bus's, the last committed one.
 *
 * **Closing** ({@link ModuleApi.close}) ends the holds and waits for the requests they held to be answered,
 * {@link RELEASED_WAIT_MS} at most. The listener closes after, so those still running on it then answer no one: a
 * failure of theirs is not reported. One whose client is still there, as on a host's own server, fails as any request
 * does. The module API still answers after it, and holds nothing.
 *
 * **The answer is the module's.** The module API adds no header and no `extensions` to it, treats a GraphQL response
 * like any other, and calls the handler before block S commits too. Only its HTTP listener sets `X-Umbra-Version`, the
 * build's version, on every answer it sends (`./api-server.ts`), not here; so another transport (the browser's) carries
 * the answer as the handler gave it. A module that states the view, height and hash it read does so itself with the
 * envelope's helpers (`./envelope.ts`: `readChainDataView`, `chainDataHeaders`, `withViewExtensions`,
 * `answerChainData`). Before block S commits, `readChainDataView` fails with `no-committed-height`, answered 503 when
 * the handler does not catch it.
 *
 * **Request bodies.** A transport learns how to read a request's body before it reads it ({@link ModuleApi.bodyRule}):
 * the route that answers the method and path is found first. A binary query route's body is its bytes, read up to the
 * route's own limit (`maxRequestBytes`) when it declares one; every other body is text, read up to the transport's
 * limit (1 MiB unless its options say otherwise), as is the body of a request no route answers, so that request's
 * refusals keep their order: the limit (413), a body that is no UTF-8 (400), then the path (400, 404, 405). A transport
 * refuses a body over the limit before it reads it whole (`./api-session.ts`, `./api-socket.ts`); {@link ModuleApi.answer}
 * refuses one over a route's own limit too, whoever calls it.
 *
 * A POST's text body is read as JSON by the component's own reader, which returns integers beyond ±(2^53 − 1) as
 * `bigint`; a GET's body is ignored. A route's body is read exactly (`readExactNumber`, `./api-json.ts`): an integer is
 * exact however it is written, and a number that would be read as another value is 400 `invalid-request`. A binary
 * query route's body reaches its handler as a `Uint8Array` of its own, neither decoded nor parsed, empty when there are
 * none; given as text (a caller of {@link ModuleApi.answer} in the process), as its UTF-8 bytes.
 *
 * **Bodies.** An answer's body is written as JSON, with `Content-Type: application/json; charset=utf-8`: a `bigint` as
 * decimal text and bytes as `0x`-prefixed lowercase hex, as the envelope writes heights and hashes. If the handler gave
 * a `Content-Type` and its body is text or bytes, the body is sent as it is. An `undefined` body is empty, and so is
 * the body of a 204, 205 or 304, whatever the handler gave, with no `Content-Type` added.
 *
 * **Errors** are `{ "error": { "code", "message" } }` with the status of {@link API_ERROR_STATUS}; no message repeats the
 * request's path, method or body:
 * - a path no route has: 404 `not-found`;
 * - a method the path lacks: 405 `method-not-allowed`, with `Allow`;
 * - a path or body that cannot be read: 400 `invalid-request`;
 * - a body over the route's or the transport's limit: 413 `request-too-large`;
 * - the read's timeout, or the queued writes': 504 `query-timeout`, with the database API's message; the timeout of
 *   what a route finishes after its read: the same;
 * - a `no-committed-height` the handler did not catch: 503 `no-committed-height`, with the envelope's message;
 * - anything else (a handler that throws or answers what is no answer, a database error): 500 `internal-error` with a
 *   fixed message, so no exception text, which may hold a credential, reaches a client. The error itself goes to
 *   `onError`.
 *
 * **Documentation.** With `apiDocs` on, the module API answers the paths of `./api-docs.ts` (the OpenAPI and AsyncAPI
 * documents, and their UIs) without a read. No module may register them.
 *
 * **Topics** are not registered here: modules declare them, and {@link ModuleApi.topics} is the process's bus
 * (`./topic-bus.ts`), which the subscription protocol (`./api-session.ts`) serves.
 */

import type { ReadHandle, ReadOptions, RequestWrites } from "../db/api.js";
import { finishTimeout, UmbraError } from "../db/errors.js";
import type { RequestWriter } from "../db/request-writes.js";
import { parseJsonLossless } from "../deterministic-postgresql/index.js";
import type { ApiRegistry, ModuleDeclaration, RequestHeaders } from "../modules/declaration.js";
import { mergeAreas } from "../modules/area.js";
import type { ResolvedGraph } from "../modules/graph.js";
import type { MiddlewareContext } from "../modules/middleware.js";
import { type BinaryQueryRoute, type BinaryRoute, DEFAULT_RANGE_BOUNDS, type RangeBounds, type Route, RouteError } from "../modules/route.js";
import { type ApiDocs, DocsAnswers, docsPaths } from "./api-docs.js";
import { encodeJson, readExactNumber, UnreadableNumber } from "./api-json.js";
import { runSchedule, seriesOf } from "./dispatch.js";
import type { ChainDataAnswer } from "./envelope.js";
import { HeightHolds } from "./height-holds.js";
import type { ProcessContexts } from "./process-context.js";
import { topicId, TopicBus } from "./topic-bus.js";
import type { DeclaredTopic } from "./asyncapi.js";
import { bindBinaryQueryRoute, bindBinaryRoute } from "./route-binary.js";
import {
  AnswerAfterRead,
  type BoundHandler,
  type BoundMiddleware,
  type BoundRoute,
  bindRoute,
  routeErrorAnswer,
  type RouteEntry,
} from "./route-http.js";
import { WriteQueue } from "./write-queue.js";

export { encodeJson } from "./api-json.js";
export type { JsonSchema, RouteEntry } from "./route-http.js";

/** A route's method. */
export type HttpMethod = "GET" | "POST";

/** A module's HTTP handler. */
export type HttpHandler = Parameters<ApiRegistry["http"]>[2];

/** One segment of a route's path: a literal, or a parameter's name. */
export type PathSegment = { readonly literal: string } | { readonly param: string };

/** An HTTP route a module registered. */
export interface HttpRoute {
  readonly module: string;
  readonly method: HttpMethod;
  /** As registered. */
  readonly path: string;
  readonly segments: readonly PathSegment[];
  readonly handler: HttpHandler | BoundHandler;
  /** A route's (`registry.route`): the numbers of its JSON body are read exactly (`readExactNumber`, `./api-json.ts`). */
  readonly exact: boolean;
  /** How it takes its body: as bytes (a binary query route's), or as text read as JSON. */
  readonly body: "json" | "bytes";
  /** Its own body limit (a binary query route's `maxRequestBytes`); undefined for the transport's. */
  readonly maxRequestBytes: number | undefined;
  /** What runs before its read opens; undefined for none, and for a raw handler. */
  readonly middleware: BoundMiddleware | undefined;
}

/** How a transport reads a request's body, before it reads it ({@link ModuleApi.bodyRule}). */
export interface BodyRule {
  /** As bytes, untouched (a binary query route's); else as UTF-8 text. */
  readonly bytes: boolean;
  /** The answering route's own limit; undefined for the transport's. */
  readonly maxRequestBytes: number | undefined;
}

/** One module's registration in its `on-start-api`. */
export interface ModuleRegistration {
  /** What the module's `on-start-api` is given. */
  readonly registry: ApiRegistry;
  /** Ends the registration, when the callback ended: a later call throws. */
  close(): void;
}

/** The HTTP status of each error the module API answers (see the module comment). */
export const API_ERROR_STATUS = Object.freeze({
  "invalid-request": 400,
  "not-found": 404,
  "method-not-allowed": 405,
  "request-too-large": 413,
  "internal-error": 500,
  "no-committed-height": 503,
  "query-timeout": 504,
} as const);

/** A code an error body of the module API carries. */
export type ApiErrorCode = keyof typeof API_ERROR_STATUS;

/** A request the module API can answer: its code, its status and a message a client may see. */
export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly code: ApiErrorCode;
  readonly status: number;

  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.code = code;
    this.status = API_ERROR_STATUS[code];
  }
}

/** A request, as the transport read it. */
export interface ApiRequest {
  readonly method: string;
  /** The URL's path, percent-encoded as sent. */
  readonly path: string;
  /** The URL's query parameters, in order (a `URLSearchParams` will do). */
  readonly query?: Iterable<readonly [string, string]>;
  /** The body, a POST's only: text, or bytes. A binary query route takes text as its UTF-8 bytes; any other route reads bytes as UTF-8 (400 when they are none). */
  readonly body?: string | Uint8Array;
  /** `Accept-Encoding`, `Range`, `If-Match`, `If-None-Match` and `If-Range`, passed to the handler. */
  readonly headers?: RequestHeaders;
}

/** An answer, as the transport sends it. */
export interface ApiResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array;
}

/** What a module API reads through and how. */
export interface ModuleApiOptions {
  /** The database (or its read-only item): each request is one of its reads. */
  readonly db: { read<T>(body: (read: ReadHandle) => Promise<T>, options?: ReadOptions): Promise<T> };
  /** `apiReadTimeoutMs`: each request's read is bounded by it. */
  readonly timeoutMs: number;
  /** `apiFinishTimeoutMs`: how long a route may take after its read; {@link DEFAULT_FINISH_TIMEOUT_MS} unless given. */
  readonly finishTimeoutMs?: number;
  /** Runs what a request queued to write; without it, such a request fails. */
  readonly write?: RequestWriter;
  /** Told of every failure answered 500, with the route: the runner logs it (redacted). */
  readonly onError?: (error: unknown, where: { readonly module: string; readonly route: string }) => void;
  /** The process's topic bus; one with no topics unless given. */
  readonly topics?: TopicBus;
  /**
   * `apiNextHeightWaitMs`: how long a request for exactly the next height is held at most, in milliseconds. With 0, or
   * without it, no request is held.
   */
  readonly nextHeightWaitMs?: number;
}

/** How long a route may take to finish its answer after its read, unless the core entry's `apiFinishTimeoutMs` sets it. */
export const DEFAULT_FINISH_TIMEOUT_MS = 20_000;

/** How long {@link ModuleApi.close} waits for the requests it released to be answered, in milliseconds. */
export const RELEASED_WAIT_MS = 50;

/** One request of a route with middleware, while it is answered. */
interface Call {
  /** Resolves once its answer is made. */
  readonly answered: Promise<void>;
  /** How many holds it has now: one, unless its middleware waits for several heights at once. */
  holds: number;
  /** Set when a close waited for it no longer: once its client is gone too, its failure is reported to no one. */
  abandoned: boolean;
  /** Aborted when its client left, or its connection was closed. */
  readonly signal: AbortSignal;
}

/** A request's body, parameters and headers, as a handler gets them. */
type HandlerRequest = Parameters<HttpHandler>[0] & { readonly headers: RequestHeaders };

/** The content type of every JSON body the module API writes. */
export const JSON_CONTENT_TYPE = "application/json; charset=utf-8";

const INTERNAL = "the module API could not answer the request";
/** What a request whose client left while its middleware ran is answered; no one reads it. */
const CLIENT_LEFT = "the client disconnected before the request was answered";
const LITERAL = /^[A-Za-z0-9\-._~!$&'()*+,;=@]+$/;
const PARAMETER = /^:([A-Za-z_][A-Za-z0-9_]*)$/;
/** A header's name (RFC 9110 §5.1, a token) and value (tabs, visible ASCII and obs-text), as Node.js checks them. */
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const HEADER_VALUE = /^[\t\x20-\x7e\x80-\xff]*$/;
/** The statuses whose answer has no body (RFC 9110 §15.3.5, §15.3.6, §15.4.5): sent with none, and no `Content-Type`. */
const NO_BODY_STATUSES: ReadonlySet<number> = new Set([204, 205, 304]);
/** The request headers a handler gets (see the module comment). */
const HANDLER_HEADERS: readonly (keyof RequestHeaders)[] = Object.freeze(["acceptEncoding", "range", "ifMatch", "ifNoneMatch", "ifRange"]);
const PATH_RULE =
  `"/" or "/" and segments, each of letters, digits and -._~!$&'()*+,;=@, or :name for a parameter`;

/** The answer to a request the module API refuses with `code` (see the module comment). */
export function apiErrorResponse(code: ApiErrorCode, message: string, headers: Record<string, string> = {}): ApiResponse {
  return {
    status: API_ERROR_STATUS[code],
    headers: { "Content-Type": JSON_CONTENT_TYPE, ...headers },
    body: encodeJson({ error: { code, message } }) as string,
  };
}

/** The answer to a body over `max` bytes. */
export const requestTooLarge = (max: number): ApiResponse => apiErrorResponse("request-too-large", `the request body is larger than ${max} bytes`);

/** `bytes` as UTF-8 text, or null when they are none. */
export function utf8Text(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** `body` as bytes of their own buffer, at offset 0: text as its UTF-8, none as no bytes; a view of part of a buffer copied. */
function ownBytes(body: string | Uint8Array | undefined): Uint8Array {
  if (body === undefined) return new Uint8Array(0);
  if (typeof body === "string") return new TextEncoder().encode(body);
  return body.byteOffset === 0 && body.buffer.byteLength === body.byteLength ? body : body.slice();
}

/** How many bytes `body` takes as UTF-8. */
const bodyBytes = (body: ApiRequest["body"] = ""): number => (typeof body === "string" ? new TextEncoder().encode(body) : body).byteLength;

/** `value` as a height: a `bigint`, or a number that is a safe integer, from 0; null for anything else. */
function heightOf(value: unknown): bigint | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  return typeof value === "bigint" && value >= 0n ? value : null;
}

/** The segments of `path`, registered by `module` with `method`; throws a `TypeError` for a path that is none. */
function parsePath(module: string, method: HttpMethod, path: unknown): PathSegment[] {
  if (typeof path !== "string") throw new TypeError(`${module} registered ${method} with a path that is not a string`);
  const refuse = (why: string) => new TypeError(`${module} registered ${method} ${path}, ${why}`);
  if (!path.startsWith("/")) throw refuse(`which is not a path: ${PATH_RULE}`);
  if (path === "/") return [];
  const names = new Set<string>();
  return path
    .slice(1)
    .split("/")
    .map((segment): PathSegment => {
      const parameter = PARAMETER.exec(segment)?.[1];
      if (parameter !== undefined) {
        if (names.has(parameter)) throw refuse(`which names the parameter ${parameter} twice`);
        names.add(parameter);
        return Object.freeze({ param: parameter });
      }
      if (!LITERAL.test(segment)) throw refuse(`which is not a path: ${PATH_RULE}`);
      return Object.freeze({ literal: segment });
    });
}

/** One registration, in order. */
type Registration = { readonly kind: "http"; readonly route: HttpRoute };

/** A route's shape: its method and segments, parameters' names left out. */
const shapeOf = (route: HttpRoute): string =>
  `${route.method} /${route.segments.map((segment) => ("literal" in segment ? segment.literal : ":")).join("/")}`;

/** What the modules register in `on-start-api` (see the module comment). */
export class ApiRoutes {
  readonly #registrations: Registration[] = [];
  readonly #routes = new Map<string, RouteEntry>();
  /** Routes of one id registered by two modules: the first and the later one. */
  readonly #clashes: (readonly [RouteEntry, RouteEntry])[] = [];
  /** What each module that gave one reads the height it serves with. */
  readonly #served = new Map<string, () => unknown>();
  /** The `apiDocs` setting: what documentation the module API serves. */
  readonly docs: ApiDocs;
  /** The `apiRangeHeights` and `apiRangeBytes` settings, given to every route's handler in its context. */
  readonly range: RangeBounds;
  readonly #reserved: ReadonlySet<string>;

  constructor(options: { readonly docs?: ApiDocs; readonly range?: RangeBounds } = {}) {
    this.docs = options.docs ?? "off";
    this.range = Object.freeze({ ...(options.range ?? DEFAULT_RANGE_BOUNDS) });
    this.#reserved = new Set(docsPaths(this.docs));
  }

  /** The routes registered with `registry.route`, in registration order: the catalog every transport serves from. */
  get routes(): readonly RouteEntry[] {
    return Object.freeze([...this.#routes.values()]);
  }

  /** The HTTP routes registered, in registration order. */
  get http(): readonly HttpRoute[] {
    return Object.freeze(this.#registrations.map((r) => r.route));
  }

  /** What each module that gave one (`registry.servedHeight`) reads the height it serves with, by module. */
  get servedHeights(): ReadonlyMap<string, () => unknown> {
    return new Map(this.#served);
  }

  /** A registry for `module`'s `on-start-api`, valid until {@link ModuleRegistration.close}. */
  open(module: string): ModuleRegistration {
    let open = true;
    const after = (what: string) =>
      `${module} registered ${what} after its on-start-api callback ended: modules register their API once, at startup`;
    const http = (method: HttpMethod, path: string, handler: HttpHandler | BoundHandler, exact = false, rule?: BodyRule, middleware?: BoundMiddleware): void => {
      if (method !== "GET" && method !== "POST") {
        throw new TypeError(`${module} registered the method ${String(method)}, which is neither GET nor POST`);
      }
      const segments = parsePath(module, method, path);
      if (this.#reserved.has(`/${segments.map((segment) => ("literal" in segment ? segment.literal : ":")).join("/")}`)) {
        throw new TypeError(`${module} registered ${method} ${path}, where the core serves the API's documentation (apiDocs)`);
      }
      if (typeof handler !== "function") {
        throw new TypeError(`${module} registered ${method} ${path} with a handler that is not a function`);
      }
      this.#registrations.push({
        kind: "http",
        route: Object.freeze({
          module,
          method,
          path,
          segments: Object.freeze(segments),
          handler,
          exact,
          body: rule?.bytes === true ? "bytes" : "json",
          maxRequestBytes: rule?.maxRequestBytes,
          middleware,
        }),
      });
    };
    const route = (declared: Route | BinaryRoute | BinaryQueryRoute, bind: (module: string, route: never, range: RangeBounds) => BoundRoute): void => {
      if (!open) throw new Error(after(`the route ${String((declared as { name?: unknown } | null)?.name)}`));
      const bound = bind(module, declared as never, this.range);
      const { id, kind, maxRequestBytes } = bound.entry;
      const known = this.#routes.get(id);
      if (known?.module === module) throw new TypeError(`${module} registered the route ${id} twice: a route's name is registered once in its area`);
      http(bound.entry.http.method, bound.entry.http.path, bound.handler, true, { bytes: kind === "binary-query", maxRequestBytes }, bound.middleware);
      // Another module's route of this id is refused by `check`, as a duplicate path is.
      if (known === undefined) this.#routes.set(id, bound.entry);
      else this.#clashes.push([known, bound.entry]);
    };
    const registry: ApiRegistry = Object.freeze({
      route: (declared: Route): void => route(declared, bindRoute),
      binaryRoute: (declared: BinaryRoute): void => route(declared, bindBinaryRoute),
      binaryQueryRoute: (declared: BinaryQueryRoute): void => route(declared, bindBinaryQueryRoute),
      servedHeight: (read: () => number | bigint | null | undefined): void => {
        if (!open) throw new TypeError(after("the height it serves"));
        if (typeof read !== "function") throw new TypeError(`${module} registered the height it serves with something that is not a function`);
        if (this.#served.has(module)) throw new TypeError(`${module} registered the height it serves twice: it is given once, for all the module's routes`);
        this.#served.set(module, read);
      },
      http: (method: HttpMethod, path: string, handler: HttpHandler): void => {
        if (!open) throw new Error(after(`${String(method)} ${String(path)}`));
        http(method, path, handler);
      },
    });
    return Object.freeze({
      registry,
      close: () => {
        open = false;
      },
    });
  }

  /**
   * Refuses the first registration, in registration order, whose method and path (parameters' names aside) an earlier
   * one has: `duplicate-api-route`, naming the route as first registered and both modules. Then two routes of one id,
   * two of `topics` of one id (`duplicate-api-route`), and an area the routes and `topics` give two descriptions
   * (`conflicting-api-area`).
   */
  check(topics: readonly DeclaredTopic[] = []): void {
    const seen = new Map<string, Registration>();
    for (const registration of this.#registrations) {
      const key = this.key(registration.kind, registration.route.module, shapeOf(registration.route));
      const first = seen.get(key);
      if (first === undefined) {
        seen.set(key, registration);
        continue;
      }
      const shown = `${first.route.method} ${first.route.path}`;
      const modules = [first.route.module, registration.route.module];
      const who = modules[0] === modules[1] ? `${modules[0]} registers ${shown} twice` : `${modules[0]} and ${modules[1]} both register ${shown}`;
      throw new UmbraError("duplicate-api-route", `${who}: a route is registered once`, {
        kind: first.kind,
        route: shown,
        modules,
      });
    }
    const clash = this.#clashes[0];
    if (clash !== undefined) {
      const [first, later] = clash;
      throw new UmbraError("duplicate-api-route", `${first.module} and ${later.module} both register the route ${first.id}: a route's name is registered once in its area`, {
        kind: "route",
        route: first.id,
        modules: [first.module, later.module],
      });
    }
    const declared = new Map<string, DeclaredTopic>();
    for (const entry of topics) {
      const id = topicId(entry.topic);
      const earlier = declared.get(id);
      if (earlier !== undefined) {
        throw new UmbraError("duplicate-api-route", `${earlier.module} and ${entry.module} both declare the topic ${id}: a topic's name is declared once in its area`, {
          kind: "topic",
          route: id,
          modules: [earlier.module, entry.module],
        });
      }
      declared.set(id, entry);
    }
    const { conflict } = mergeAreas([...[...this.#routes.values()].map((entry) => entry.area), ...topics.map((entry) => entry.topic.area)]);
    if (conflict !== undefined) {
      throw new UmbraError(
        "conflicting-api-area",
        `the area ${conflict[0].name} is given two descriptions: define it once (src/modules/areas.ts) and import it where it is extended`,
        { area: conflict[0].name, descriptions: conflict.map((area) => area.description) },
      );
    }
  }

  /** The key two registrations collide on: their kind and route (`module` is the registering module's). */
  protected key(kind: Registration["kind"], _module: string, route: string): string {
    return `${kind} ${route}`;
  }
}

/** Whether `route`'s segments match the request's `segments` (decoded). */
const matches = (route: HttpRoute, segments: readonly string[]): boolean =>
  route.segments.length === segments.length &&
  route.segments.every((segment, index) => !("literal" in segment) || segment.literal === segments[index]);

/** A route's specificity as text — `0` for a literal segment, `1` for a parameter — smaller being more specific. */
const specificity = (route: HttpRoute): string => route.segments.map((segment) => ("param" in segment ? "1" : "0")).join("");

/** The module API over checked routes (see the module comment). */
export class ModuleApi {
  readonly #http: readonly HttpRoute[];
  readonly #docs: DocsAnswers;
  readonly #options: ModuleApiOptions;
  readonly #served: ReadonlyMap<string, () => unknown>;
  readonly #holds: HeightHolds;
  /** The requests that have a hold now. */
  readonly #held = new Set<Call>();
  /** The process's topic bus, which subscriptions are served from. */
  readonly topics: TopicBus;

  constructor(routes: ApiRoutes, options: ModuleApiOptions) {
    this.#http = routes.http;
    this.topics = options.topics ?? new TopicBus();
    this.#docs = new DocsAnswers(routes.docs, routes.routes, this.topics.declared);
    this.#options = options;
    this.#served = routes.servedHeights;
    this.#holds = new HeightHolds({ limitMs: options.nextHeightWaitMs });
  }

  /** How many requests are held until a height is served, now. */
  get held(): number {
    return this.#holds.size;
  }

  /** The route that answers `method` at `path` (percent-encoded, as sent) and the path's segments, or the refusal. */
  #resolve(method: string, path: string): { readonly route: HttpRoute; readonly segments: readonly string[] } | { readonly refused: ApiResponse } {
    let segments: string[];
    try {
      segments = path === "/" ? [] : path.slice(1).split("/").map(decodeURIComponent);
    } catch {
      return { refused: apiErrorResponse("invalid-request", "the request path is not valid percent-encoded UTF-8") };
    }
    if (path.startsWith("/") && this.#docs.serves(`/${segments.join("/")}`)) {
      if (method !== "GET") return { refused: apiErrorResponse("method-not-allowed", "this path answers GET, not this method", { Allow: "GET" }) };
      const answered = this.#docs.answer(`/${segments.join("/")}`);
      return { refused: answered === null ? apiErrorResponse("not-found", "this build carries no Swagger UI") : { ...answered, headers: { ...answered.headers } } };
    }
    const candidates = path.startsWith("/") ? this.#http.filter((route) => matches(route, segments)) : [];
    if (candidates.length === 0) {
      return { refused: apiErrorResponse("not-found", "no module API route answers this method and path") };
    }
    // Checked routes that match one path with one method differ in a literal against a parameter: one is the most specific.
    const route = candidates
      .filter((candidate) => candidate.method === method)
      .reduce<HttpRoute | undefined>(
        (best, candidate) => (best === undefined || specificity(candidate) < specificity(best) ? candidate : best),
        undefined,
      );
    if (route === undefined) {
      const allow = [...new Set(candidates.map((candidate) => candidate.method))].sort().join(", ");
      return { refused: apiErrorResponse("method-not-allowed", `this path answers ${allow}, not this method`, { Allow: allow }) };
    }
    return { route, segments };
  }

  /**
   * How a transport reads the body of a request of `method` at `path` (percent-encoded, as sent), before it reads it
   * (see **Request bodies** in the module comment): the answering route's; text with the transport's limit when no route
   * answers it.
   */
  bodyRule(method: string, path: string): BodyRule {
    const resolved = this.#resolve(method, path);
    if ("refused" in resolved) return { bytes: false, maxRequestBytes: undefined };
    return { bytes: resolved.route.body === "bytes", maxRequestBytes: resolved.route.maxRequestBytes };
  }

  /**
   * Answers `request` (see the module comment); never rejects. `signal` is aborted by a caller whose client left: it ends
   * a request whose middleware runs, and changes nothing of any other.
   */
  async answer(request: ApiRequest, options: { readonly signal?: AbortSignal } = {}): Promise<ApiResponse> {
    const resolved = this.#resolve(request.method, request.path);
    if ("refused" in resolved) return resolved.refused;
    const { route, segments } = resolved;
    let body: unknown;
    if (route.body === "bytes") {
      const bytes = ownBytes(request.method === "POST" ? request.body : undefined);
      if (route.maxRequestBytes !== undefined && bytes.byteLength > route.maxRequestBytes) return requestTooLarge(route.maxRequestBytes);
      body = bytes;
    } else if (request.method === "POST" && request.body !== undefined && request.body !== "") {
      const text = typeof request.body === "string" ? request.body : utf8Text(request.body);
      if (text === null) return apiErrorResponse("invalid-request", "the request body is not UTF-8");
      if (text !== "") {
        try {
          body = parseJsonLossless(text, route.exact ? readExactNumber : undefined);
        } catch (error) {
          return apiErrorResponse("invalid-request", error instanceof UnreadableNumber ? error.message : "the request body is not JSON");
        }
      }
    }
    const params: Record<string, string> = Object.create(null);
    for (const [name, value] of request.query ?? []) if (!(name in params)) params[name] = value;
    route.segments.forEach((segment, index) => {
      if ("param" in segment) params[segment.param] = segments[index] as string;
    });
    const headers: { -readonly [name in keyof RequestHeaders]: string } = {};
    for (const name of HANDLER_HEADERS) {
      const value = request.headers?.[name];
      if (value !== undefined) headers[name] = value;
    }
    const req: HandlerRequest = Object.freeze({ params: Object.freeze(params), body, headers: Object.freeze(headers) });
    if (route.middleware === undefined) return this.#run(route, req);
    let answered: () => void = () => undefined;
    const signal = options.signal ?? new AbortController().signal;
    const call: Call = { answered: new Promise((resolve) => (answered = resolve)), holds: 0, abandoned: false, signal };
    try {
      const ended = await this.#before(route, route.middleware, req, request.body, call);
      return ended ?? (await this.#run(route, req, call));
    } finally {
      answered();
    }
  }

  /**
   * Runs `route`'s middleware for `req`, sent with `body` (see the module comment): undefined when the request goes on to
   * the route, else its answer. Never rejects.
   */
  async #before(
    route: HttpRoute,
    middleware: BoundMiddleware,
    req: HandlerRequest,
    body: ApiRequest["body"],
    call: Call,
  ): Promise<ApiResponse | undefined> {
    const { signal } = call;
    let input: unknown;
    try {
      input = middleware.inputOf(req);
    } catch {
      // An input the schema refuses: the route reads it again and answers its refusal.
      return undefined;
    }
    const latestHeight = () => this.#latest(route.module);
    const over = new AbortController();
    const context: MiddlewareContext = Object.freeze({
      input,
      route: middleware.route,
      headers: req.headers,
      signal,
      latestHeight,
      untilHeight: async (height: number | bigint): Promise<void> => {
        const asked = heightOf(height);
        if (asked === null) return;
        call.holds++;
        this.#held.add(call);
        await this.#holds.wait(asked, latestHeight, bodyBytes(body), AbortSignal.any([signal, over.signal]));
        if (--call.holds === 0) this.#held.delete(call);
      },
    });
    const left = () => apiErrorResponse("invalid-request", CLIENT_LEFT);
    try {
      for (const step of middleware.steps) {
        if (signal.aborted) return left();
        await step(context);
      }
      return signal.aborted ? left() : undefined;
    } catch (error) {
      if (signal.aborted) return left();
      if (!(error instanceof RouteError)) return this.#failed(route, error, call);
      try {
        return this.#encode(routeErrorAnswer(error));
      } catch (unsendable) {
        // A hint's body JSON has no value for.
        return this.#failed(route, unsendable, call);
      }
    } finally {
      over.abort();
    }
  }

  /** The newest height `module`'s routes serve, from memory; null for none. Never throws. */
  #latest(module: string): bigint | null {
    const read = this.#served.get(module);
    if (read === undefined) return this.topics.height;
    try {
      return heightOf(read());
    } catch {
      return null;
    }
  }

  /**
   * Ends the holds, then waits for the requests they held to be answered, {@link RELEASED_WAIT_MS} at most (see the
   * module comment). For a carrier that closes next; closing twice is harmless.
   */
  async close(): Promise<void> {
    const released = [...this.#held];
    this.#holds.close();
    if (released.length === 0) return;
    let limit: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      // A turn after the last answer is made, so that its carrier has written it.
      Promise.all(released.map((call) => call.answered)).then(() => new Promise<void>((resolve) => setTimeout(resolve, 0))),
      new Promise<void>((resolve) => (limit = setTimeout(resolve, RELEASED_WAIT_MS))),
    ]);
    clearTimeout(limit);
    for (const call of released) call.abandoned = true;
  }

  /** Runs `route`'s handler for `req` in a read of its own, then what it queued to write; `call` when middleware ran. Never rejects. */
  async #run(route: HttpRoute, req: HandlerRequest, call?: Call): Promise<ApiResponse> {
    try {
      const queue = new WriteQueue();
      const inRead = await this.#options.db.read((read) => this.handle(route, req, read, queue), {
        timeoutMs: this.#options.timeoutMs,
      });
      const answered = inRead instanceof AnswerAfterRead ? await this.#finish(inRead) : inRead;
      const writes = queue.close();
      // Before the writes, so that an answer that cannot be sent writes nothing.
      const response = this.#encode(answered);
      if (writes.length > 0) {
        if (this.#options.write === undefined) throw new Error("this module API runs no writes");
        await this.#options.write(route.module, writes);
      }
      return response;
    } catch (error) {
      if (error instanceof UmbraError && error.code === "query-timeout") return apiErrorResponse("query-timeout", error.message);
      // The view of a read before block S (`readChainDataView`), which the handler did not catch.
      if (error instanceof UmbraError && error.code === "no-committed-height") {
        return apiErrorResponse("no-committed-height", error.message);
      }
      return this.#failed(route, error, call);
    }
  }

  /** `answer` finished, its request's read having ended: `query-timeout` past `finishTimeoutMs`, its signal aborted. */
  async #finish(answer: AnswerAfterRead): Promise<ChainDataAnswer> {
    const ms = this.#options.finishTimeoutMs ?? DEFAULT_FINISH_TIMEOUT_MS;
    const over = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = finishTimeout(ms);
        // First the answer, so that what `finish` throws once aborted does not take its place.
        reject(error);
        over.abort(error);
      }, ms);
    });
    try {
      return await Promise.race([answer.finish(over.signal), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The answer to a request of `route` that failed with `error`, reported unless a close abandoned it and its client is gone. */
  #failed(route: HttpRoute, error: unknown, call?: Call): ApiResponse {
    if (call?.abandoned !== true || !call.signal.aborted) this.#report(error, { module: route.module, route: `${route.method} ${route.path}` });
    return apiErrorResponse("internal-error", INTERNAL);
  }

  /** Tells `onError` of `error`; an `onError` that throws is ignored, so nothing it does fails an answer. */
  #report(error: unknown, where: { readonly module: string; readonly route: string }): void {
    try {
      this.#options.onError?.(error, where);
    } catch {
      // The logger's own failure is not the request's.
    }
  }

  /**
   * `route`'s handler called with `req` and `read`, its answer checked and returned as the handler wrote it: the module
   * API adds nothing to it. The listener's `X-Umbra-Version` is set where it sends. A route's answer that finishes after
   * the read is returned as it is. Protected for the negative controls, which add the envelope back or set the version
   * here.
   */
  protected async handle(route: HttpRoute, req: Parameters<HttpHandler>[0], read: ReadHandle, writes: RequestWrites): Promise<ChainDataAnswer | AnswerAfterRead> {
    const answer: unknown = await route.handler(req, read, writes);
    if (answer instanceof AnswerAfterRead) return answer;
    const where = `the handler of ${route.method} ${route.path}`;
    if (typeof answer !== "object" || answer === null) {
      throw new Error(`${where} answered ${answer === null ? "null" : String(answer)}, not { status, headers?, body }`);
    }
    const { status, headers, body } = answer as { status?: unknown; headers?: unknown; body?: unknown };
    if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
      throw new Error(`${where} answered the status ${String(status)}, not an integer from 200 to 599`);
    }
    if (headers !== undefined) {
      if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
        throw new Error(`${where} answered headers that are not an object`);
      }
      for (const [name, value] of Object.entries(headers)) {
        if (typeof value !== "string") throw new Error(`${where} answered a header ${name} whose value is not a string`);
        if (!HEADER_NAME.test(name) || !HEADER_VALUE.test(value)) {
          throw new Error(`${where} answered a header ${JSON.stringify(name)} that HTTP cannot carry (RFC 9110 §5)`);
        }
      }
    }
    return { status, headers: { ...(headers as Record<string, string> | undefined) }, body };
  }

  /** `answered` as the transport sends it (see the module comment). */
  #encode(answered: ChainDataAnswer): ApiResponse {
    const headers: Record<string, string> = { ...answered.headers };
    const typed = Object.keys(headers).some((name) => name.toLowerCase() === "content-type");
    const { status, body } = answered;
    if (NO_BODY_STATUSES.has(status)) return { status, headers, body: "" };
    if (typed && (typeof body === "string" || body instanceof Uint8Array)) return { status, headers, body };
    const text = encodeJson(body);
    if (text === undefined) return { status, headers, body: "" };
    if (!typed) headers["Content-Type"] = JSON_CONTENT_TYPE;
    return { status, headers, body: text };
  }
}

/** What {@link registerModuleApis} runs over. */
export interface ApiStartup {
  /** The database's resolved graph: `modules` in startup order, and the `ranges` this process may run. */
  readonly graph: Pick<ResolvedGraph, "modules" | "ranges">;
  /** The process contexts, sealed. */
  readonly contexts: ProcessContexts;
  /** The database's cursor; null or absent for a new database. */
  readonly cursor?: bigint | null;
}

/**
 * The modules that run: those active at a height above the cursor. One whose revisions end at the cursor is in the
 * range that holds it only so that the cursor's callbacks are delivered again; it registers no API and no topic.
 */
export function runningModules(graph: Pick<ResolvedGraph, "modules" | "ranges">, cursor: bigint | null): ModuleDeclaration[] {
  const above = graph.ranges.filter(({ range }) => cursor === null || range.to === null || range.to > cursor);
  const running = new Set(above.flatMap((range) => range.order.map((part) => part.id)));
  return graph.modules.filter((part) => running.has(part.id));
}

/**
 * Runs `on-start-api` (see the module comment) into `routes`, then refuses duplicates; resolves with `routes`.
 *
 * Rejects with:
 * - the dispatch's `CallbackFailure` (point `on-start-api`, the module) for a callback that fails, a malformed
 *   registration included, and a refused `publish` of the module, caught or not;
 * - the first refused `publish` of the process made meanwhile;
 * - or `duplicate-api-route` or `conflicting-api-area`.
 */
export async function registerModuleApis(startup: ApiStartup, routes: ApiRoutes = new ApiRoutes()): Promise<ApiRoutes> {
  const { graph, contexts } = startup;
  if (!contexts.sealed) {
    throw new Error("registerModuleApis: on-start-api runs once the process contexts are sealed, after every on-start-db");
  }
  const running = runningModules(graph, startup.cursor ?? null);
  await runSchedule(
    seriesOf("on-start-api", running),
    {
      contextOf: (id) => contexts.of(id),
      invoke: async (part, call) => {
        const registration = routes.open(part.id);
        try {
          await call(registration.registry);
        } finally {
          registration.close();
        }
        const refused = contexts.refusalOf(part.id);
        if (refused !== undefined) throw refused;
      },
    },
  );
  contexts.check();
  routes.check(running.flatMap((part) => (part.topics ?? []).map((topic) => ({ module: part.id, topic }))));
  return routes;
}
