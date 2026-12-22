import { baseV10 } from "../base-v10.ts";
import { pinnedState } from "../../chain-client/pinned-state.ts";
import { defineRoute, type Area, uintText } from "umbradb";
import { z } from "zod";

const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
type Block = {height:number; key:string; expires:number};
type Read = ReturnType<typeof baseV10>;

// A late RPC response cannot resurrect a dropped block. Cache by block object
// so a rollback followed by a new best header at the same height starts clean.
export function openingRoute(area: Area, address: string, blocks: () => Block[],
  load = async (key: string) => {
    const node = process.env.UMBRADB_NODE_URL;
    if (process.env.UMBRADB_NETWORK !== "preprod" || !node?.startsWith("ws://127.0.0.1:"))
      throw Error("Local Preprod only");
    return baseV10(await pinnedState(node, address, key));
  }) {
  const cache = new WeakMap<Block, Promise<Read | null>>();
  function read(b: Block) {
    let found = cache.get(b);
    if (!found) {
      found = load(b.key).catch(() => null);
      cache.set(b, found);
    }
    return found;
  }
  return defineRoute({
    area, name:"getOpening", description:"Reversible receipt and account preview for onboarding.",
    http:{method:"GET",path:"/opening"},
    input:z.object({receipt:hash}),
    output:z.strictObject({address:hash, hint:z.strictObject({
      provisional:z.literal(true), height:uintText(64), blockHash:hash, ttlMs:z.int().positive(),
      receipt:hash, commander:hash, payout:hash, home:z.string(), opened:z.boolean(),
      revision:z.string(), deposit:z.strictObject({asset:z.string(),amount:z.string()}).nullable(),
    }).nullable()}),
    async handle({receipt}, ctx) {
      const eligible = () => blocks().filter(b => BigInt(b.height) > ctx.height && b.expires > performance.now());
      const candidates = eligible();
      const rows = await Promise.all(candidates.map(read));
      for (const [i,b] of candidates.entries()) {
        try {
          const row = rows[i];
          const commander = row?.("receipt",receipt)?.binding;
          if (!row || !commander) continue;
          const account = row("account",commander);
          const deposit = row("deposit",receipt);
          if (!account || (deposit && deposit.commander !== commander) || !eligible().includes(b)) continue;
          const ttlMs = Math.ceil(b.expires - performance.now());
          if (ttlMs <= 0) continue;
          return { address, hint:{provisional:true as const, blockHash:b.key, height:BigInt(b.height),
            ttlMs, receipt, commander, payout:account.payout!, home:account.home!,
            opened:account.opened === "1", revision:account.revision!,
            deposit:deposit ? {asset:deposit.asset!, amount:deposit.amount!} : null} };
        } catch { /* Unknown contract revision. Keep waiting for normal reconciliation. */ }
      }
      return {address,hint:null};
    },
  });
}
