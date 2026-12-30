/**
 * The errors of the server's IPIR+SP layer. One class, by kind, so that a caller tells a request the scheme refuses
 * (the client's mistake) from everything else.
 */

/**
 * - `not-built`: the add-on is not built, does not load, or was built from another version of this layer;
 * - `unavailable`: no answer backend of the process's setting passed its probe, or none it lists takes a table (the
 *   CPU not being listed); the message carries the probe's report;
 * - `refused`: a request the scheme refuses (its length, magic or setup identifier is not the table's, or its payload
 *   is not canonical), or a call that is not whole requests or holds more than 32; nothing was answered;
 * - `busy`: the process has as many answers in flight as it takes (`load({ maxAnswersInFlight })`); nothing was
 *   answered, and the same call may be made again later (a route answers it with 503 and `Retry-After`);
 * - `past-busy`: the answer needs a state of an earlier height that is not in memory, and the process makes as many again
 *   as it does at a time; nothing was answered, and the same call may be made again later, or at the latest height;
 * - `invalid`: a use the table does not allow (a shape the profile refuses, cells of the wrong length, a write outside
 *   the table, a block that cannot be compiled yet, an unknown backend), or an argument the add-on cannot take;
 * - `released`: a table used after `release()`;
 * - `failed`: the add-on's code failed; the table is as it was.
 */
export type IpirSpErrorKind = "not-built" | "refused" | "busy" | "past-busy" | "invalid" | "released" | "failed" | "unavailable";

/** An error of the server's IPIR+SP layer. */
export class IpirSpError extends Error {
  override readonly name = "IpirSpError";
  readonly kind: IpirSpErrorKind;

  constructor(kind: IpirSpErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}

/**
 * The add-on writes its error's kind first, in brackets: `[refused] …`, `[busy] …`, `[past-busy] …`,
 * `[invalid] …`, `[failed] …` or `[unavailable] …`.
 */
const KIND = /^\[(refused|busy|past-busy|invalid|failed|unavailable)\] ([\s\S]*)$/;

/**
 * The codes N-API gives an argument it cannot convert (a number where a string is expected, a `Uint8Array` where a
 * `Uint16Array` is): the caller's mistake, not the add-on's.
 */
const ARGUMENT_CODES = new Set([
  "InvalidArg",
  "ObjectExpected",
  "StringExpected",
  "NameExpected",
  "FunctionExpected",
  "NumberExpected",
  "BooleanExpected",
  "ArrayExpected",
  "BigintExpected",
  "DateExpected",
  "ArrayBufferExpected",
  "DetachableArraybufferExpected",
]);

/** The layer's error for an error the add-on threw or rejected with. */
export function addonError(error: unknown): IpirSpError {
  if (error instanceof IpirSpError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const match = KIND.exec(message);
  if (match !== null) return new IpirSpError(match[1] as IpirSpErrorKind, match[2]!, { cause: error });
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && ARGUMENT_CODES.has(code)) {
    return new IpirSpError("invalid", `an argument the add-on cannot take: ${message}`, { cause: error });
  }
  return new IpirSpError("failed", `the IPIR+SP add-on failed: ${message}`, { cause: error });
}
