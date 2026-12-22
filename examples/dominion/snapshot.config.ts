// Continue all revisions in the published snapshot before adding our API modules.
import base, { modules as historyModules } from "../../deploy/veritee/umbradb.config.ts";
import { defineConfig, MOD_CONFIRMATIONS } from "umbradb";
import { MOD_DOMINION } from "./mod-dominion.ts";

if (process.env.UMBRADB_NETWORK !== "preprod" ||
    !process.env.UMBRADB_LISTEN_API?.startsWith("127.0.0.1:") ||
    !process.env.UMBRADB_LISTEN_ADMIN?.startsWith("127.0.0.1:"))
  throw Error("Use Preprod and loopback API/admin listeners");

export const modules = [...historyModules, MOD_CONFIRMATIONS, MOD_DOMINION];
export default defineConfig({
  ...base,
  entries: [
    ...base.entries,
    MOD_CONFIRMATIONS.entry({ start: 0, config: {} }),
    MOD_DOMINION.entry({ start: 0, config: { bases: "0x" + process.env.BASES } }),
  ],
});
