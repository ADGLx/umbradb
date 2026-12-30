/**
 * The follower's errors. One class, by kind, so that a sync module tells them apart without reading their text.
 *
 * - `closed`: the follower, or the name, is closed.
 * - `stopped`: the follower stopped after a table refused its serve once another was served; every answer, masks
 *   read and preparation fails until the module starts it again.
 * - `pending`: a height is being prepared, or one prepared is neither published nor discarded: one at a time.
 * - `stale`: a preparation that no longer matches what the follower serves (it was published or discarded already,
 *   or the tables it was planned on changed since); nothing of it was served, and the follower goes on.
 * - `no-layout`: no allowed layout holds a name's records: it would need more tables than a call takes. The name stops
 *   following (it is reported, and its view says so).
 * - `not-following`: a preparation or a publication of a name that stopped following. A call or a masks read to it is
 *   refused with the table layer's `NoTable` (`../routes.ts`), which its routes answer as for an absent name.
 */
export type FollowErrorKind = "closed" | "stopped" | "pending" | "stale" | "no-layout" | "not-following";

/** An error of the follower. */
export class FollowError extends Error {
  override readonly name = "FollowError";
  readonly kind: FollowErrorKind;

  constructor(kind: FollowErrorKind, message: string, options?: ErrorOptions) {
    super(message, options);
    this.kind = kind;
  }
}

/** Whether `error` is the follower's error of `kind`. */
export function isFollowError(error: unknown, kind?: FollowErrorKind): error is FollowError {
  return error instanceof FollowError && (kind === undefined || error.kind === kind);
}
