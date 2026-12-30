/**
 * Routes over HTTP: how the core serves a module's route (`../modules/route.ts`) through the module API's HTTP
 * handlers (`./module-api.ts`). {@link bindRoute} checks a route as it is registered and gives its catalog entry and
 * its HTTP handler. Another transport binds the same {@link RouteEntry} its own way.
 *
 * **Registration** refuses, with a `TypeError` naming the module and the route:
 * - a name that is not lowerCamelCase, a handler that is not a function, a schema that is not a zod schema or that
 *   wire side JSON cannot carry (`z.toJSONSchema`);
 * - an area that is none (`../modules/area.ts`);
 * - no `http`, or one whose method is neither `GET` nor `POST` or whose path does not start with `/`;
 * - a `POST` whose path takes a parameter: a `POST`'s input is its body;
 * - a `GET` whose input is not an object of text, numbers and booleans, or whose path names a parameter the input
 *   lacks: a `GET`'s input is its parameters. A binary query route's input is its parameters too, though it is a
 *   `POST` (`./route-binary.ts`): its body is the bytes;
 * - a `maxRequestBytes`, which only a binary query route takes;
 * - a `middleware` that is not an array of functions.
 *
 * **Where.** `/<area>` and the hint's path. The module that serves a route is no part of its path or its id, so a
 * route can move between modules; two routes of one path or id refuse startup (`duplicate-api-route`).
 *
 * **Input.** A `GET`'s input is its parameters, the query's and the path's. They arrive as text: each is read as the
 * type its schema asks for (a number, `true` or `false`), and left as text where the schema takes text or the text is
 * not of that type. A parameter that is text or a number (`"all"` or a count) is read as text first, and as the number
 * if the schema refuses the text. A `POST`'s input is its JSON body, whose numbers are read exactly
 * (`readExactNumber`, `./api-json.ts`), and a parameter sent with it is refused. A name the input schema
 * does not declare is refused at the top level; write nested objects with `z.strictObject` to refuse them there too.
 * Then the schema checks the input. Each refusal is 400 `invalid-request`, whose message names paths and rules, never
 * the values sent: at most three problems, each name and rule cut to a fixed length. A message a schema writes itself
 * (`{ error: … }`) is sent as written, so it must hold nothing of the input.
 *
 * **Answer.** The handler's output is written with the output schema (as `z.encode` does), which checks it. One it refuses, or
 * that JSON has no value for (`undefined`, a number that is not finite), is a bug in the module: it is thrown, so the
 * module API answers 500 `internal-error` and reports it, and nothing half-right is sent. Otherwise what the schema wrote is sent, as ASCII JSON ({@link encodeAsciiJson}) with
 * {@link JSON_HEADERS}.
 *
 * **Errors.** A `RouteError` is answered with its kind's status ({@link ROUTE_ERROR_STATUS}) in the module API's
 * envelope, `{ "error": { "code", "message" } }`; one with an HTTP hint (`RouteErrorHttp`) with the hint's status, its
 * headers beside the core's, and its body in place of the envelope when it gives one ({@link routeErrorAnswer}). Any
 * other error is the module API's 500, a hint's body that JSON cannot carry included.
 *
 * **One height.** Each answer is read at the latest committed height and carries the chain-data headers
 * (`./envelope.ts`). Before block S commits, a route answers 503 `no-committed-height` without running its handler.
 *
 * **After the read.** A handler that returns `afterRead(finish)` (`../modules/route.ts`) is answered by `finish`, run
 * once the request's read ended: {@link answerAtView} then gives an {@link AnswerAfterRead}, which the module API
 * finishes. The chain-data headers, the output's check, a `RouteError`'s answer and the queued writes are those of an
 * output returned at once.
 *
 * **Middleware** (`../modules/middleware.ts`): a route that lists any is bound with them and with the function that reads
 * its input, so that the module API runs them before the read, on the input the handler gets ({@link BoundMiddleware}).
 *
 * **Range bounds.** Every handler's context carries the core entry's `apiRangeHeights` and `apiRangeBytes`
 * (`RangeBounds`), given to the bind functions; their defaults where none are given.
 */

import { z } from "zod";
import { UmbraError } from "../db/errors.js";
import { type Area, areaNameOf } from "../modules/area.js";
import type { ApiRegistry, RequestHeaders } from "../modules/declaration.js";
import type { MiddlewareContext, RouteMiddleware } from "../modules/middleware.js";
import type { ReadHandle, RequestWrites } from "../db/api.js";
import {
  AfterRead,
  type AnyBinaryQueryRoute,
  type AnyBinaryRoute,
  type AnyRoute,
  DEFAULT_RANGE_BOUNDS,
  invalidRequest,
  type RangeBounds,
  RouteError,
  type RouteContext,
  type RouteErrorKind,
  type RouteHttp,
} from "../modules/route.js";
import { writtenSide } from "../helpers/bigint-text.js";
import { encodeAsciiJson, readExactNumber } from "./api-json.js";
import { CHAIN_DATA_HEADERS, chainDataHeaders, NO_COMMITTED_HEIGHT_STATUS, readChainDataView } from "./envelope.js";
import { jsonWriter } from "./json-writer.js";
import { WriteQueue } from "./write-queue.js";

/** A JSON Schema, as `z.toJSONSchema` writes it. */
export type JsonSchema = Readonly<Record<string, unknown>>;

/** A registered route, as the core keeps it: what any transport needs to serve it and to describe it. */
export interface RouteEntry {
  readonly module: string;
  readonly area: Area;
  readonly name: string;
  /** `<area>.<name>`: the route's identity on every transport. */
  readonly id: string;
  readonly description?: string;
  /** What a client sends, as JSON Schema: the input schema's wire side. */
  readonly input: JsonSchema;
  /** What a client receives, as JSON Schema: the output schema's wire side. */
  readonly output: JsonSchema;
  /** A binary route's: the JSON it may answer instead of bytes, when it declares one. */
  readonly json?: JsonSchema;
  /** Where the HTTP adapter serves it: the method and the whole path, `/<area>` included. */
  readonly http: RouteHttp;
  /**
   * `binary` for a binary route, whose answer is bytes; `binary-query` for a binary query route, whose body is bytes too
   * (`./route-binary.ts`).
   */
  readonly kind: "json" | "binary" | "binary-query";
  /** A binary route's declared media type, if it gives one. */
  readonly contentType?: string;
  /** A binary query route's: what its body is, as JSON Schema (bytes). */
  readonly body?: JsonSchema;
  /** A binary query route's own body limit, when it declares one; the listener's limit otherwise. */
  readonly maxRequestBytes?: number;
  /** The declaration itself. */
  readonly route: AnyRoute | AnyBinaryRoute | AnyBinaryQueryRoute;
}

/** A route's answer that is not made yet: `finish` makes it once the request's read ended (**After the read** above). */
export class AnswerAfterRead {
  readonly finish: (signal: AbortSignal) => Promise<Answer>;

  constructor(finish: (signal: AbortSignal) => Promise<Answer>) {
    this.finish = finish;
  }
}

/** A route's handler, as the module API calls it: a raw HTTP handler that may leave its answer to finish after the read. */
export type BoundHandler = (...given: Parameters<Parameters<ApiRegistry["http"]>[2]>) => Promise<Answer | AnswerAfterRead>;

/** A route's middleware bound to HTTP: what the module API runs before it opens the request's read. */
export interface BoundMiddleware {
  /** The functions, in the route's order: at least one. */
  readonly steps: readonly RouteMiddleware[];
  /** The request's input as the route's handler gets it; throws what the handler would answer for one it refuses. */
  readonly inputOf: (request: Parameters<BoundInput["inputOf"]>[0] & { readonly headers?: RequestHeaders }) => unknown;
  /** How their context names the route. */
  readonly route: MiddlewareContext["route"];
}

/** A route bound to HTTP: its entry, the handler the module API calls, and what runs before it. */
export interface BoundRoute {
  readonly entry: RouteEntry;
  readonly handler: BoundHandler;
  /** Absent when the route lists no middleware. */
  readonly middleware?: BoundMiddleware;
}

/** The HTTP status of each kind of `RouteError`. */
export const ROUTE_ERROR_STATUS: Readonly<Record<RouteErrorKind, number>> = Object.freeze({
  "invalid-argument": 400,
  "not-found": 404,
  "out-of-range": 400,
  "failed-precondition": 400,
  "resource-exhausted": 429,
  unimplemented: 501,
  unavailable: 503,
});

/** The headers of every answer of a route. */
export const JSON_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
});

/** The most problems one 400 answer lists, and the most characters of a name and of a rule in it. */
const MAX_ERRORS = 3;
const MAX_NAME = 64;
const MAX_RULE = 200;

/** `text`, cut to `most` characters: a client's own names are in a message, never at the length the client chose. */
const clip = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most)}…` : text);
const NAME = /^[a-z][A-Za-z0-9]{0,63}$/;
/** A JSON number, as a `GET` parameter writes one. */
const NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;

/** What a `GET` parameter's text may be read as. */
type Scalar = "string" | "number" | "boolean";

/** An answer of a route, as its HTTP handler gives it. */
export type Answer = { status: number; headers: Record<string, string>; body: string | Uint8Array };

export const answer = (status: number, body: unknown, headers: Record<string, string> = {}): Answer =>
  answerOfText(status, encodeAsciiJson(body), headers);

/** The answer of `status` whose body is `text`, written JSON. */
const answerOfText = (status: number, text: string, headers: Record<string, string>): Answer => ({
  status,
  headers: { ...JSON_HEADERS, ...headers },
  body: text,
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The scalar types the JSON Schema `schema` takes (`null` aside); undefined when it takes anything else. */
function scalarsOf(schema: unknown): Set<Scalar> | undefined {
  if (!isRecord(schema)) return undefined;
  const out = new Set<Scalar>();
  const add = (type: unknown): boolean => {
    if (type === "string" || type === "number" || type === "boolean") out.add(type);
    else if (type === "integer") out.add("number");
    else if (type !== "null") return false;
    return true;
  };
  const members = [schema.anyOf, schema.oneOf, schema.allOf].flatMap((list) => (Array.isArray(list) ? list : []));
  if (members.length > 0) {
    for (const member of members) {
      const scalars = scalarsOf(member);
      if (scalars === undefined) return undefined;
      for (const scalar of scalars) out.add(scalar);
    }
    return out;
  }
  if (schema.type !== undefined) return (Array.isArray(schema.type) ? schema.type : [schema.type]).every(add) ? out : undefined;
  const values = "const" in schema ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : undefined;
  if (values === undefined) return undefined;
  return values.every((value) => add(value === null ? "null" : typeof value)) ? out : undefined;
}

/**
 * A parameter's `text` as the first of `scalars` it is: text where the schema takes text or it is none of them. A
 * number is read as a body's is (`readExactNumber`): an integer exactly, and text where it would be read as another
 * value, so the schema refuses it.
 */
function coerce(text: string, scalars: ReadonlySet<Scalar>): string | number | bigint | boolean {
  if (scalars.has("string")) return text;
  if (scalars.has("boolean") && (text === "true" || text === "false")) return text === "true";
  if (scalars.has("number") && NUMBER.test(text)) {
    try {
      return readExactNumber(text);
    } catch {
      return text;
    }
  }
  return text;
}

/**
 * The top-level names `schema` declares, when it refuses the others: an object's properties, or those of every member
 * of a union of such objects. Undefined when it takes names it does not declare (`z.looseObject`, `z.record`) or is no
 * object.
 */
function declaredNames(schema: JsonSchema): Set<string> | undefined {
  const members = [schema.anyOf, schema.oneOf].flatMap((list) => (Array.isArray(list) ? list : []));
  if (members.length > 0) {
    const out = new Set<string>();
    for (const member of members) {
      const names = isRecord(member) ? declaredNames(member) : undefined;
      if (names === undefined) return undefined;
      for (const name of names) out.add(name);
    }
    return out;
  }
  if (schema.type !== "object" || !isRecord(schema.properties)) return undefined;
  if (schema.additionalProperties !== undefined && schema.additionalProperties !== false) return undefined;
  return new Set(Object.keys(schema.properties));
}

/**
 * `error`'s issues as `<where><path>: <rule>`, at most three, each name and rule cut to a fixed length. zod's own rules
 * name paths and types, never the values sent; a message a schema writes itself is given as written.
 */
function issuesOf(error: z.ZodError, where: string): string[] {
  return error.issues
    .slice(0, MAX_ERRORS)
    .map((issue) => `${where}${issue.path.map((part) => `/${clip(String(part), MAX_NAME)}`).join("")}: ${clip(issue.message, MAX_RULE)}`);
}

/** A route's checked name, input and place: what JSON and binary routes share. */
export interface BoundInput {
  readonly area: Area;
  readonly name: string;
  readonly id: string;
  readonly description?: string;
  /** The input schema's wire side. */
  readonly input: JsonSchema;
  /** The method and the whole path, `/<area>` included. */
  readonly http: RouteHttp;
  /** A `TypeError` refusing the route, naming the module and the route. */
  readonly refuse: (why: string) => TypeError;
  /** The request's input as the schema read it; throws the 400 for one it refuses. */
  readonly inputOf: (request: { params: Record<string, string>; body: unknown }) => unknown;
  /** The route's middleware, in its order; empty for none. */
  readonly middleware: readonly RouteMiddleware[];
}

/** The wire side of `route`'s `side` schema as JSON Schema; throws `refuse`'s `TypeError` for one JSON cannot carry. */
export function jsonSchemaOf(
  route: AnyRoute | AnyBinaryRoute | AnyBinaryQueryRoute,
  side: "input" | "output" | "json",
  refuse: (why: string) => TypeError,
): JsonSchema {
  const schema: unknown = (route as Partial<Record<"input" | "output" | "json", unknown>>)[side];
  if (!isRecord(schema) || typeof schema.safeParse !== "function" || !("_zod" in schema)) throw refuse(`whose ${side} is not a zod schema`);
  try {
    // A schema's wire side is its input side, whichever way the route uses it; an output shows only what is written.
    return Object.freeze(z.toJSONSchema(schema as unknown as z.ZodType, { io: "input", ...(side === "input" ? {} : { override: writtenSide }) }));
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    const fix = /default/i.test(why)
      ? "give a bigintText's default on the wire side, .prefault(\"0\")"
      : "for an integer beyond 2^53, use bigintText() or uintText(bits)";
    throw refuse(`whose ${side} schema JSON cannot carry (${why}): ${fix}`);
  }
}

/**
 * `route`'s area, name, handler, input and `http`, checked (see the module comment). Its input
 * is a `POST`'s JSON body and a `GET`'s parameters, or its parameters whatever the method with `inputFrom`
 * `"parameters"` (a binary query route's, whose body is bytes). Throws a `TypeError` for a route that cannot be served.
 */
export function bindInput(
  module: string,
  route: AnyRoute | AnyBinaryRoute | AnyBinaryQueryRoute,
  inputFrom: "method" | "parameters" = "method",
): BoundInput {
  if (typeof route !== "object" || route === null) throw new TypeError(`${module} registered a route that is not an object`);
  const { area, name, description, handle, middleware = [] } = route;
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new TypeError(`${module} registered a route whose name is not lowerCamelCase (a letter, then up to 63 letters and digits): ${JSON.stringify(name)}`);
  }
  const refuse = (why: string) => new TypeError(`${module} registered the route ${name}, ${why}`);
  const areaName = areaNameOf(area);
  if (areaName === undefined) throw refuse("whose area is not an area: give one of src/modules/areas.ts, or defineArea({ name })");
  if (area.description !== undefined && typeof area.description !== "string") throw refuse(`whose area ${areaName}'s description is not a string`);
  if (typeof handle !== "function") throw refuse("whose handle is not a function");
  if (description !== undefined && typeof description !== "string") throw refuse("whose description is not a string");
  // Spread, as `every` skips the holes of a sparse array.
  if (!Array.isArray(middleware) || ![...middleware].every((step) => typeof step === "function")) throw refuse("whose middleware is not an array of functions");
  const input = jsonSchemaOf(route, "input", refuse);
  // The schema as registered: what the catalog describes is what each request is checked against.
  const inputSchema: z.ZodType = route.input;

  const hint: unknown = route.http;
  if (!isRecord(hint)) throw refuse("whose http is not { method, path }: every route says where HTTP serves it");
  const { method: hintMethod, path } = hint;
  if (hintMethod !== "GET" && hintMethod !== "POST") throw refuse(`whose http method is ${String(hintMethod)}, neither GET nor POST`);
  /** Whether the input is the request's parameters (a `GET`'s, a binary query route's), not a JSON body. */
  const fromParameters = hintMethod === "GET" || inputFrom === "parameters";
  /** Who takes its input as parameters, as a refusal names it, and what it is told to do instead. */
  const [taker, instead] = hintMethod === "GET" ? ["a GET", ": use POST"] : ["a binary query route", ": its body is the bytes"];
  if (typeof path !== "string" || !path.startsWith("/")) throw refuse(`whose http path does not start with /: ${JSON.stringify(path)}`);
  const pathParameters = path
    .split("/")
    .filter((segment) => segment.startsWith(":"))
    .map((segment) => segment.slice(1));
  /** A `GET`'s parameters: what each one's text may be read as. */
  const parameters = new Map<string, ReadonlySet<Scalar>>();
  /** What a parameter that is text or something else is read as when it is not taken as text. */
  const withoutText = (scalars: ReadonlySet<Scalar>): ReadonlySet<Scalar> => new Set([...scalars].filter((scalar) => scalar !== "string"));
  if (!fromParameters) {
    if (pathParameters.length > 0) throw refuse(`whose POST path takes the parameter ${pathParameters[0]}: a POST's input is its body, so use GET or put it in the body`);
  } else {
    if (input.type !== "object" || !isRecord(input.properties)) throw refuse(`whose input is not an object: ${taker}'s input is its parameters${hintMethod === "GET" ? ", so use POST" : ""}`);
    for (const [key, property] of Object.entries(input.properties)) {
      const scalars = scalarsOf(property);
      if (scalars === undefined) throw refuse(`whose input ${key} ${taker}'s parameters cannot carry (text, numbers and booleans only)${instead}`);
      parameters.set(key, scalars);
    }
    const missing = pathParameters.find((parameter) => !parameters.has(parameter));
    if (missing !== undefined) throw refuse(`whose path names the parameter ${missing}, which its input schema lacks`);
  }
  const declared = declaredNames(input);

  const inputOf = (request: { params: Record<string, string>; body: unknown }): unknown => {
    const sent = Object.keys(request.params);
    if (!fromParameters && sent.length > 0) throw invalidRequest("input: a POST route takes its input in its JSON body, not in parameters");
    const named = fromParameters ? sent : isRecord(request.body) ? Object.keys(request.body) : [];
    const unknown = declared === undefined ? [] : named.filter((key) => !declared.has(key));
    if (unknown.length > 0) {
      throw invalidRequest(unknown.slice(0, MAX_ERRORS).map((key) => `input/${clip(key, MAX_NAME)}: not an input of this route`).join("; "));
    }
    if (!fromParameters) {
      const parsed = inputSchema.safeParse(request.body);
      if (parsed.success) return parsed.data;
      throw invalidRequest(request.body === undefined ? "input: a JSON body is required" : issuesOf(parsed.error, "input").join("; "));
    }
    /** The parameters, each read as its schema's type; those of `asOther` not as text, where the schema also takes text. */
    const read = (asOther: ReadonlySet<string>): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const key of sent) {
        const text = request.params[key] as string;
        const scalars = parameters.get(key);
        const value = scalars === undefined ? text : coerce(text, asOther.has(key) ? withoutText(scalars) : scalars);
        // Defined, not assigned: a parameter named `__proto__` is a property like any other.
        Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
      }
      return out;
    };
    const parsed = inputSchema.safeParse(read(new Set()));
    if (parsed.success) return parsed.data;
    // A parameter the schema takes as text or as a number ("all" or a count) was read as text. Where the schema refused
    // that text, read it as the other type and ask again.
    const refused = new Set(parsed.error.issues.map((issue) => String(issue.path[0])));
    const retry = new Set(sent.filter((key) => refused.has(key) && (parameters.get(key)?.has("string") ?? false) && (parameters.get(key)?.size ?? 0) > 1));
    if (retry.size > 0) {
      const again = inputSchema.safeParse(read(retry));
      if (again.success) return again.data;
    }
    throw invalidRequest(issuesOf(parsed.error, "input").join("; "));
  };

  return Object.freeze({
    area: Object.freeze({ name: areaName, ...(area.description === undefined ? {} : { description: area.description }) }),
    name,
    id: `${areaName}.${name}`,
    ...(description === undefined ? {} : { description }),
    input,
    http: Object.freeze({ method: hintMethod, path: path === "/" ? `/${areaName}` : `/${areaName}${path}` }),
    refuse,
    inputOf,
    // As registered: a list changed later changes nothing.
    middleware: Object.freeze([...middleware]),
  });
}

/**
 * `bound`'s middleware for the module API, their input read with `inputOf` (the handler's own); nothing when the route,
 * registered by `module`, lists none.
 */
export function boundMiddleware(module: string, bound: BoundInput, inputOf: BoundMiddleware["inputOf"]): { readonly middleware?: BoundMiddleware } {
  if (bound.middleware.length === 0) return {};
  const route = Object.freeze({ id: bound.id, module, method: bound.http.method, path: bound.http.path });
  return { middleware: Object.freeze({ steps: bound.middleware, inputOf, route }) };
}

/**
 * The answer to `error` with the chain-data `headers` (see **Errors** in the module comment): its kind's status in the
 * envelope, or its HTTP hint's status, headers and body. Throws a `TypeError` for a hint's body JSON cannot carry.
 */
export function routeErrorAnswer(error: RouteError, headers: Record<string, string> = {}): Answer {
  const envelope = { error: { code: error.code, message: error.message } };
  const { http } = error;
  if (http === undefined) return answer(ROUTE_ERROR_STATUS[error.kind], envelope, headers);
  // The hint's headers name none the core writes (`RouteError` refuses them), so neither side replaces the other's.
  return answer(http.status, http.body === undefined ? envelope : http.body, { ...http.headers, ...headers });
}

/**
 * `answer` called at `read`'s committed height with its context (the `range` bounds in it) and chain-data headers; a
 * `RouteError` it throws is answered as {@link routeErrorAnswer} says with those headers and drops what the handler
 * queued to write, and 503 `no-committed-height` before block S without calling it. An answer left to finish after the
 * read is given back as one, with the same rules for its error and its writes.
 */
export async function answerAtView(
  read: ReadHandle,
  writes: RequestWrites,
  answerWith: (context: RouteContext, headers: Record<string, string>) => Promise<Answer | AnswerAfterRead>,
  range: RangeBounds = DEFAULT_RANGE_BOUNDS,
): Promise<Answer | AnswerAfterRead> {
  let view: Awaited<ReturnType<typeof readChainDataView>>;
  try {
    view = await readChainDataView(read);
  } catch (error) {
    if (!(error instanceof UmbraError && error.code === "no-committed-height")) throw error;
    return answer(NO_COMMITTED_HEIGHT_STATUS, { error: { code: error.code, message: error.message } });
  }
  const headers = chainDataHeaders(view);
  const queue = new WriteQueue();
  /** What `run` answers: its queued writes passed on, or dropped with its `RouteError` answered. */
  const settled = async <T>(run: () => Promise<T>): Promise<T | Answer> => {
    try {
      const answered = await run();
      if (!(answered instanceof AnswerAfterRead)) for (const { sql, params } of queue.close()) writes.queueWrite(sql, params);
      return answered;
    } catch (error) {
      queue.close();
      if (error instanceof RouteError) return routeErrorAnswer(error, headers);
      throw error;
    }
  };
  const { queueWrite } = queue;
  const context = Object.freeze({ read, height: view.height, hash: headers[CHAIN_DATA_HEADERS.hash] as string, range, queueWrite });
  const answered = await settled(() => answerWith(context, headers));
  return answered instanceof AnswerAfterRead ? new AnswerAfterRead((signal) => settled(() => answered.finish(signal))) : answered;
}

/**
 * What makes the 200 of the route `id` from its handler's result and the answer's headers: checked and written with
 * `schema`, in one pass where it can ({@link jsonWriter}). What that writer does not take is encoded, then written,
 * which gives the same text for a value the schema takes, and the error for one it refuses.
 */
export function jsonAnswers(id: string, schema: z.ZodType): (result: unknown, headers: Record<string, string>) => Answer {
  const writeOnce = jsonWriter(schema);
  /** The handler's `result` as the schema writes it. */
  const write = (result: unknown) => {
    try {
      return z.safeEncode(schema, result as never);
    } catch (error) {
      // What is no issue of the value: a transform, which reads one way only.
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`the route ${id}'s output schema cannot write an answer (${why}): an output takes a codec, never a transform`);
    }
  };
  return (result, headers) => {
    const text = writeOnce?.(result);
    if (text !== undefined) return answerOfText(200, text, headers);
    const written = write(result);
    if (!written.success) {
      throw new Error(`the route ${id} built an answer its output schema refuses: ${issuesOf(written.error, "answer").join("; ")}`);
    }
    try {
      return answer(200, written.data, headers);
    } catch (error) {
      // What the schema took and JSON has no value for: `undefined`, or a number that is not finite.
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`the route ${id} built an answer JSON cannot carry (${why}): an output is a JSON value, null where there is none`);
    }
  };
}

/**
 * `route`, registered by `module`, checked and bound to HTTP (see the module comment), its handler given `range` in
 * its context. Throws a `TypeError` for a route that cannot be served.
 */
export function bindRoute(module: string, route: AnyRoute, range: RangeBounds = DEFAULT_RANGE_BOUNDS): BoundRoute {
  const bound = bindInput(module, route);
  const { id, inputOf } = bound;
  // Given through a variable or from JavaScript, where TypeScript does not see it, it would otherwise be ignored.
  if ((route as { readonly maxRequestBytes?: unknown }).maxRequestBytes !== undefined) {
    throw bound.refuse("whose maxRequestBytes a JSON route does not take: only a binary query route has a body limit of its own");
  }
  const output = jsonSchemaOf(route, "output", bound.refuse);
  const { handle } = route;
  const outputSchema: z.ZodType = route.output;
  const entry: RouteEntry = Object.freeze({
    module,
    area: bound.area,
    name: bound.name,
    id,
    ...(bound.description === undefined ? {} : { description: bound.description }),
    input: bound.input,
    output,
    http: bound.http,
    kind: "json",
    route,
  });

  const answerOf = jsonAnswers(id, outputSchema);
  const handler: BoundRoute["handler"] = (request, read, writes) =>
    answerAtView(read, writes, async (context, headers) => {
      const result: unknown = await handle.call(route, inputOf(request), context);
      if (result instanceof AfterRead) return new AnswerAfterRead(async (signal) => answerOf(await result.finish(signal), headers));
      return answerOf(result, headers);
    }, range);
  return Object.freeze({ entry, handler, ...boundMiddleware(module, bound, inputOf) });
}
