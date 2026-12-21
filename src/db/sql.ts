/**
 * The SQL of the database itself rather than of a module: what the process asks the server about itself.
 */

import type { ReadHandle } from "./api.js";

/** The server's version, as `server_version` gives it. */
export const SERVER_VERSION_SQL = "SELECT current_setting('server_version') AS version";

/** The server's version (`server_version`), or undefined when the read gives no row. Takes any handle that reads. */
export async function serverVersion(read: Pick<ReadHandle, "query">): Promise<string | undefined> {
  const [row] = await read.query(SERVER_VERSION_SQL);
  return row?.version as string | undefined;
}
