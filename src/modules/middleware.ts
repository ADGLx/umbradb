/**
 * Route middleware: steps the core runs before a route, in the order the route lists them (`middleware` of a `Route`,
 * a `BinaryRoute` and a `BinaryQueryRoute`, `./route.ts`).
 *
 * - **When.** After the core read the request and its input, and before it opens the request's database read: a
 *   middleware has no read, and a request in one holds no session of the database. An input the route's schema refuses
 *   runs none: the route answers it.
 * - **What it may do.** Return, now or later, so the request goes on to the next one and then to the route; or refuse
 *   the request by throwing a `RouteError`, answered as a route's refusal is, without the headers of a height (nothing
 *   was read). Any other error is a bug, answered as a handler's is.
 * - **One argument**, a frozen {@link MiddlewareContext}, so that a later field breaks no middleware.
 * - **{@link waitForHeight}** is the one the core ships: a request for exactly the next height waits until the module
 *   serves it. How often the height is read, how long and how many requests wait is the core's
 *   (`../runner/height-holds.ts`): a module gives only where a request names its height.
 */

import type { RequestHeaders } from "./declaration.js";

/** What the core gives a middleware: one frozen object, so that a later field breaks none. */
export interface MiddlewareContext<I = unknown> {
  /** The request's input, as the route's schema read it. */
  readonly input: I;
  /** The route called: its id (`<area>.<name>`), the module that serves it, its method and its path as served. */
  readonly route: { readonly id: string; readonly module: string; readonly method: "GET" | "POST"; readonly path: string };
  /** The request headers a handler gets. */
  readonly headers: RequestHeaders;
  /** Aborted when the client disconnects. */
  readonly signal: AbortSignal;
  /**
   * The newest height the module serves, or null: the last committed height, unless the module gives its own
   * (`api.servedHeight`).
   */
  readonly latestHeight: () => bigint | null;
  /**
   * Resolves once the module serves `height`; at once unless `height` is exactly the next one. It also resolves when the
   * core holds the request no longer (its limit passed, the client left, the module API closes) or cannot hold it, so a
   * resolved wait does not say that the height is served. Never rejects.
   */
  readonly untilHeight: (height: number | bigint) => Promise<void>;
}

/** A step the core runs before a route's read opens. Returning lets the request go on; a `RouteError` refuses it. */
export type RouteMiddleware<I = unknown> = (context: MiddlewareContext<I>) => void | Promise<void>;

/**
 * A middleware that holds a request for exactly the next height until the module serves it, or until the core's limit
 * (`apiNextHeightWaitMs`). `select` gives the height the request names, from its input:
 *
 *     middleware: [waitForHeight(({ input }) => input.height)]
 *
 * Every other request goes on at once: one for a height served, one further ahead, and one `select` gives nothing for.
 * It refuses nothing itself: a request whose wait ends without the height gets the route's own answer.
 */
export const waitForHeight =
  <I>(select: (context: MiddlewareContext<I>) => number | bigint | undefined): RouteMiddleware<I> =>
  async (context) => {
    const height = select(context);
    if (height !== undefined) await context.untilHeight(height);
  };
