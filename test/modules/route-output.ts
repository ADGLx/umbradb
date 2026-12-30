import { AfterRead } from "../../src/modules/route.js";

/**
 * The output of a route whose handler returned `returned`, for tests that call a handler without the module API: the
 * output itself, or what `afterRead` finishes. As the core does, call it once the read given to the handler ended.
 */
export const outputOf = async <T>(returned: T | AfterRead<T>, signal: AbortSignal = new AbortController().signal): Promise<T> =>
  returned instanceof AfterRead ? returned.finish(signal) : returned;
