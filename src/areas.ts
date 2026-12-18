/**
 * The standard areas of the module API (`./modules/area.ts`). No module owns them: a module that serves part of one
 * imports it from here.
 */

import { defineArea } from "./modules/area.js";

export const CHAIN_AREA = defineArea({ name: "chain", description: "Blocks, transactions, the chain's head and the ledger's parameters." });

export const CONTRACTS_AREA = defineArea({ name: "contracts", description: "Contract deployments, states and the events contracts log." });

export const UNSHIELDED_AREA = defineArea({ name: "unshielded", description: "Unshielded outputs and how each block changes them." });

export const SHIELDED_AREA = defineArea({ name: "shielded", description: "Private sync of shielded coins: manifests, public files and IPIR+SP queries." });

export const DUST_AREA = defineArea({ name: "dust", description: "Private sync of Dust: manifests, public files and IPIR+SP queries." });

export const TOKEN_METADATA_AREA = defineArea({ name: "token-metadata", description: "Token metadata: names, symbols and decimals." });

export const HOLDINGS_AREA = defineArea({ name: "holdings", description: "Confidential holdings: sessions, sources and balances." });

export const EVM_RPC_AREA = defineArea({ name: "evm-rpc", description: "Confidential holdings served as an EVM JSON-RPC endpoint." });
