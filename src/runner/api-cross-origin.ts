/**
 * The module API listener's cross-origin answers, under the core setting `apiCorsOrigins`: `"*"`, any origin, or the
 * origins allowed. Without the setting none of this applies, and the listener answers as it does without it. A web page
 * served from another origin calls the server through its visitor's browser, which shows the page an answer only if
 * the answer names the page's origin, and which asks first (a preflight, `OPTIONS`) before a request that sends
 * `If-Match`, `If-None-Match`, `If-Range`, a `Range` of more than one simple range, or a body labelled
 * `application/json` or `application/octet-stream`.
 *
 * With the setting:
 * - **A preflight** — `OPTIONS` with `Origin` and `Access-Control-Request-Method` — from an allowed origin, on a path a
 *   route serves, is answered 204 ({@link preflightAnswer}) with `Access-Control-Allow-Methods` (the methods the path
 *   answers, as the module API's router names them in its 405's `Allow`), `Access-Control-Allow-Headers`
 *   ({@link ALLOWED_REQUEST_HEADERS}) and `Access-Control-Max-Age` ({@link PREFLIGHT_MAX_AGE_S}). On a path nothing
 *   serves it gets what a GET there gets: 404, or 400 for a path that cannot be read.
 * - **Every answer** to a request from an allowed origin, errors and refusals included, carries
 *   `Access-Control-Allow-Origin` (the origin, or `*` under `"*"`) and `Access-Control-Expose-Headers`
 *   ({@link EXPOSED_HEADERS}), each replacing a handler's own header of its name in any letter case
 *   ({@link withCorsHeaders}).
 * - **Every answer** carries `Vary: Origin`, whatever the request's `Origin`, merged into a handler's own `Vary`: an
 *   answer differs by `Origin`, so a cache must not give the answer to one origin, or to none, to another (the Fetch
 *   standard, "CORS protocol and HTTP caches").
 * - A request from an origin that is not allowed, or with no `Origin`, is answered as without the setting, `Vary`
 *   aside: the server refuses nothing, and the browser hides the answer from the page. An `OPTIONS` without
 *   `Access-Control-Request-Method` is no preflight, and is answered as without the setting (405 with `Allow`).
 * - Never `Access-Control-Allow-Credentials`: the module API has no cookies and no logins.
 *
 * Not here: the WebSocket's upgrade (a browser asks nothing before one, and an upgrade with any `Origin` is accepted,
 * with the setting or without), the handlers a library host mounts in its own server (cross-origin answers are that
 * server's), and the admin listener. The module imports nothing of Node.js at run time.
 */

import type { OutgoingHttpHeader } from "node:http";
import type { HeadersArgument } from "./api-answers.js";
import { answerRequest } from "./api-session.js";
import type { ApiResponse, ModuleApi } from "./module-api.js";

/** `apiCorsOrigins`: `"*"`, any origin, or the origins allowed, each as a browser sends it in `Origin`. */
export type CorsOrigins = "*" | readonly string[];

/**
 * The request headers a page may send (`Access-Control-Allow-Headers`): `Range`, `If-Match`, `If-None-Match` and
 * `If-Range`, which the module API passes to a handler, and `Content-Type`, which no route reads but a page sends with a
 * body it labels (JSON, or a binary query route's bytes as `application/octet-stream`). `Accept-Encoding`, which a
 * handler gets too, is the browser's own to write.
 */
export const ALLOWED_REQUEST_HEADERS: readonly string[] = Object.freeze(["Content-Type", "If-Match", "If-None-Match", "If-Range", "Range"]);

/**
 * The answer headers a page may read (`Access-Control-Expose-Headers`) besides those every browser shows it
 * (`Content-Type`, `Content-Length`, `Cache-Control`, …): a binary route's `Accept-Ranges`, `Content-Range` and `ETag`
 * (a binary query route's answer has its `ETag` too); the module API's `Allow` on a 405; `Retry-After`, which a route's
 * refusal sends through its HTTP hint; the core's `X-Umbra-Version` and `X-Umbra-Config-Hash`, and the envelope's
 * `X-Umbra-View`, `X-Umbra-Height` and `X-Umbra-Hash`; and the `X-Umbra-Block-…` and `X-Umbra-State-…` of
 * `contracts.getState`'s bytes.
 */
export const EXPOSED_HEADERS: readonly string[] = Object.freeze([
  "Accept-Ranges",
  "Allow",
  "Content-Range",
  "ETag",
  "Retry-After",
  "X-Umbra-Block-Hash",
  "X-Umbra-Block-Height",
  "X-Umbra-Block-Version",
  "X-Umbra-Config-Hash",
  "X-Umbra-Hash",
  "X-Umbra-Height",
  "X-Umbra-State-Hash",
  "X-Umbra-State-Height",
  "X-Umbra-State-Version",
  "X-Umbra-Version",
  "X-Umbra-View",
]);

/**
 * How long a browser may keep a preflight's answer, in seconds: the longest every browser keeps as given. The methods a
 * path answers change only when the process restarts.
 */
export const PREFLIGHT_MAX_AGE_S = 7_200;

/**
 * The `Access-Control-Allow-Origin` of an answer to a request whose `Origin` is `origin`, under `allowed`: `*` under
 * `"*"`, the origin when the list holds it as sent, and none for an origin not allowed or no `Origin`.
 */
export function allowOriginOf(allowed: CorsOrigins, origin: string | undefined): string | undefined {
  if (origin === undefined) return undefined;
  if (allowed === "*") return "*";
  return allowed.includes(origin) ? origin : undefined;
}

/**
 * Whether a request of `method`, with `origin` and `requestMethod` (its `Access-Control-Request-Method`), is a preflight
 * from an origin `allowed` allows.
 */
export function isPreflight(allowed: CorsOrigins, method: string | undefined, origin: string | undefined, requestMethod: unknown): boolean {
  return method === "OPTIONS" && typeof requestMethod === "string" && allowOriginOf(allowed, origin) !== undefined;
}

/**
 * The answer to a preflight for `url` (see the module comment); the headers of every answer are added where it is sent
 * ({@link withCorsHeaders}). No route answers `OPTIONS` (a route is a GET or a POST), so the router answers it 405 with
 * the path's methods in `Allow` where a route serves the path, and otherwise as it answers any method there.
 */
export async function preflightAnswer(api: ModuleApi, url: URL | undefined): Promise<ApiResponse> {
  const routed = await answerRequest(api, "OPTIONS", url, "");
  const methods = routed.status === 405 ? routed.headers.Allow : undefined;
  if (methods === undefined) return routed;
  return {
    status: 204,
    headers: {
      "Access-Control-Allow-Methods": methods,
      "Access-Control-Allow-Headers": ALLOWED_REQUEST_HEADERS.join(", "),
      "Access-Control-Max-Age": String(PREFLIGHT_MAX_AGE_S),
    },
    body: "",
  };
}

/** The headers {@link withCorsHeaders} sets for an allowed origin, by their names in lower case. */
const REPLACED: ReadonlySet<string> = new Set(["access-control-allow-origin", "access-control-expose-headers"]);

/** Whether `name` is `Vary`'s, in any letter case. */
const isVary = (name: unknown): boolean => typeof name === "string" && name.toLowerCase() === "vary";

/** A `Vary` value with `Origin` in its list: as it is when it names `Origin` or `*` already. */
function varyWithOrigin(value: OutgoingHttpHeader | undefined): OutgoingHttpHeader {
  const text = Array.isArray(value) ? value.join(", ") : String(value ?? "");
  const names = text.split(",").map((name) => name.trim().toLowerCase());
  if (names.includes("origin") || names.includes("*")) return value as OutgoingHttpHeader;
  return text.trim() === "" ? "Origin" : `${text}, Origin`;
}

/**
 * `headers` with the cross-origin headers of an answer (see the module comment): `Vary: Origin`, merged into a `Vary`
 * of `headers`; and, given `allowOrigin` (the request's origin is allowed), `Access-Control-Allow-Origin` with it and
 * `Access-Control-Expose-Headers`, a header of either name in `headers` left out. The other headers are kept as they
 * are and in their order, in the form given.
 */
export function withCorsHeaders(headers: HeadersArgument | undefined, allowOrigin: string | undefined): HeadersArgument {
  const replaced = (name: unknown): boolean => allowOrigin !== undefined && typeof name === "string" && REPLACED.has(name.toLowerCase());
  const added: [string, string][] =
    allowOrigin === undefined ? [] : [["Access-Control-Allow-Origin", allowOrigin], ["Access-Control-Expose-Headers", EXPOSED_HEADERS.join(", ")]];
  if (Array.isArray(headers)) {
    const kept: OutgoingHttpHeader[] = [];
    let varied = false;
    for (let index = 0; index < headers.length; index += 2) {
      const [name, value] = [headers[index], headers[index + 1]];
      if (replaced(name)) continue;
      varied ||= isVary(name);
      kept.push(name as OutgoingHttpHeader, isVary(name) ? varyWithOrigin(value) : (value as OutgoingHttpHeader));
    }
    return [...kept, ...added.flat(), ...(varied ? [] : ["Vary", "Origin"])];
  }
  const kept = Object.entries(headers ?? {})
    .filter(([name]) => !replaced(name))
    .map(([name, value]) => [name, isVary(name) ? varyWithOrigin(value) : value] as const);
  const varied = kept.some(([name]) => isVary(name));
  return { ...Object.fromEntries(kept), ...Object.fromEntries(added), ...(varied ? {} : { Vary: "Origin" }) };
}
