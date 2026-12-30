/** Where a sync module keeps its files when its configuration names no `folder`. */

import { homedir } from "node:os";
import { join } from "node:path";

import type { SyncModule } from "../manifest.js";

/** `$HOME/.umbradb-data/<module>`: made, with its parents, when the module starts on it. */
export function defaultFolder(module: SyncModule): string {
  return join(homedir(), ".umbradb-data", module);
}
