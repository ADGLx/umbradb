import type { Database } from "../../src/db/api.js";
import { settlesWithin } from "./backends.js";

/** How many reads a PostgreSQL database opened by the tests runs at once: the API's default pool. */
const SESSIONS = 10;

/**
 * Whether every read session of `db` is free: as many reads as it has are open at the same time within a second. On
 * PGlite (`singleQueue`), whose reads are one queue, one read is.
 */
export async function holdsEverySession(db: Database, singleQueue: boolean): Promise<boolean> {
  const count = singleQueue ? 1 : SESSIONS;
  let open = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let every!: () => void;
  const all = new Promise<void>((resolve) => {
    every = resolve;
  });
  const reads = Array.from({ length: count }, () =>
    db.read(async () => {
      if (++open === count) every();
      await released;
    }),
  );
  const held = await settlesWithin(all, 1_000);
  release();
  await Promise.all(reads);
  return held;
}
