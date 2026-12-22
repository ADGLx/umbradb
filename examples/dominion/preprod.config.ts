import {
  CORE_CHAIN_EVENTS, CORE_BLOCK_PARSED, CORE_TX_IDENTIFIERS, CORE_TX_RESULTS, CORE_LEDGER_STATE,
  CORE_LEDGER_PARAMETERS, CORE_CONTRACT_STATES, CORE_CONTRACT_LOGS, CORE_UNSHIELDED,
  MOD_CHAIN, MOD_CONTRACTS, MOD_CONFIRMATIONS, MOD_UNSHIELDED, coreEntry, defineConfig,
} from "umbradb";
import { MOD_DOMINION } from "./mod-dominion.ts";

export const modules = [MOD_CHAIN, MOD_CONTRACTS, MOD_CONFIRMATIONS, MOD_UNSHIELDED, MOD_DOMINION];
const start = 0;
export default defineConfig({
  entries: [
    coreEntry({ start, config: {
      network: "preprod", node: "ws://127.0.0.1:8790/rpc/midnight",
      database: { kind: "pglite", path: process.env.WORLD_DATA ?? "data/preprod-world" },
      listen: { api: "127.0.0.1:18682", admin: "127.0.0.1:18683" },
      developmentOptIn: true,
    }}),
    CORE_CHAIN_EVENTS.entry({ start, config: {} }),
    CORE_BLOCK_PARSED.entry({ start, config: {} }),
    CORE_TX_RESULTS.entry({ start, config: {} }),
    CORE_TX_IDENTIFIERS.entry({ start, config: {} }),
    CORE_LEDGER_STATE.entry({ start, config: {} }),
    CORE_LEDGER_PARAMETERS.entry({ start, config: {} }),
    CORE_CONTRACT_STATES.entry({ start, config: {} }),
    CORE_CONTRACT_LOGS.entry({ start, config: {} }),
    CORE_UNSHIELDED.entry({ start, config: {} }),
    MOD_UNSHIELDED.entry({ start, config: {} }),
    MOD_CHAIN.entry({ start, config: {} }),
    MOD_CONTRACTS.entry({ start, config: {} }),
    MOD_CONFIRMATIONS.entry({ start, config: {} }),
    MOD_DOMINION.entry({ start, config: { bases: "0x" + process.env.BASES } }),
  ],
});
