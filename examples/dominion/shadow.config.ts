import { CORE_CHAIN_EVENTS, CORE_BLOCK_PARSED, CORE_TX_IDENTIFIERS, MOD_CHAIN, MOD_CONFIRMATIONS, coreEntry, defineConfig } from "umbradb";

const start = Number(process.env.SHADOW_START);
export const modules = [MOD_CHAIN, MOD_CONFIRMATIONS];
export default defineConfig({
  entries: [
    coreEntry({ start, config: {
      network: "preprod", node: "ws://127.0.0.1:8790/rpc/midnight",
      database: { kind: "pglite", path: process.env.SHADOW_DATA ?? "data/shadow" },
      listen: { api: "127.0.0.1:18680", admin: "127.0.0.1:18681" },
      developmentOptIn: true,
    }}),
    CORE_CHAIN_EVENTS.entry({ start, config: {} }),
    CORE_BLOCK_PARSED.entry({ start, config: {} }),
    CORE_TX_IDENTIFIERS.entry({ start, config: {} }),
    MOD_CHAIN.entry({ start, config: {} }),
    MOD_CONFIRMATIONS.entry({ start, config: {} }),
  ],
});
