// Standalone shadow only. No writes or topics. The parent owns all tentative state.
import { CORE_BLOCK_PARSED, CORE_CHAIN_EVENTS, coreEntry, defineConfig, defineModule, type ParsedTransaction } from "umbradb";
import { z } from "zod";

const hex = (value: Uint8Array) => "0x" + Buffer.from(value).toString("hex");
type Header = { height: bigint; hash: Uint8Array };
function send(kind: string, block: Header, fields = {}) {
  if (process.connected) process.send?.({ kind, height: Number(block.height), hash: hex(block.hash), ...fields });
}

const probe = defineModule({
  id: "provisional-probe", version: "1.0.0", requires: ["block-parsed"],
  startsMidChain: true, configSchema: z.object({}), provides: [], migrations: [],
  points: {
    async "on-best-block"(_p, block) { send("best", block, { parent: hex(block.parentHash) }); },
    async "on-parse"(_p, block) {
      const parsed = block.items.get("block-parsed") as {
        transactions: readonly (ParsedTransaction & { outcome: string })[];
      };
      const tx = parsed.transactions.flatMap(t => {
        if (t.kind !== "regular" || !Array.isArray(t.identifiers)) return [];
        return [{ hash: hex(t.hash), ids: t.identifiers.map(hex), outcome: t.outcome,
          world: t.segments.some(s => s.calls.some(c => hex(c.address) === "0x" + process.env.BASES)) }];
      });
      send("parsed", block, { tx });
    },
    async "on-rollback"(_p, dropped) { for (const block of dropped) send("drop", block); },
    async "on-finalized"(_p, head) { send("final", head); },
    async "on-after-db-write"(_p, block) { send("commit", block); },
  },
});

const start = Number(process.env.PROBE_START);
const stop = process.env.PROBE_REPLAY === "1" ? start : undefined;
export const modules = [probe];
export default defineConfig({ entries: [
  coreEntry({ start, ...(stop ? { stop } : {}), config: {
    network: "preprod", node: "ws://127.0.0.1:8790/rpc/midnight",
    database: { kind: "pglite", path: process.env.PROBE_DB! },
    listen: { admin: stop ? "127.0.0.1:18686" : "127.0.0.1:18685" }, developmentOptIn: true,
  } }),
  CORE_CHAIN_EVENTS.entry({ start, config: {} }),
  CORE_BLOCK_PARSED.entry({ start, config: {} }),
  probe.entry({ start, config: {} }),
] });
