import { openingRoute } from "./opening.ts";
import { defineRoute, type Area, type BlockContext, type ParsedTransaction, type ProcessContext, uintText } from "umbradb";
import { z } from "zod";
import { preview } from "./preview.ts";

const hex = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");
type Header = {height: bigint; hash: Uint8Array};
const header = (b: Header) => ({height: Number(b.height), hash: hex(b.hash)});
const views = new WeakMap<ProcessContext, ReturnType<typeof preview>>();
function view(p: ProcessContext) {
  let v = views.get(p);
  if (!v) { v = preview(); views.set(p, v); }
  return v;
}

// Only a matching best header can enable a hint. No database writes, journal
// entries or finalized topics. The queue is discarded on process restart.
export const previewHooks = {
  async "on-best-block"(p: ProcessContext, b: Header & {parentHash: Uint8Array}) {
    view(p).receive({ kind: "best", ...header(b), parent: hex(b.parentHash) });
  },
  async "on-parse"(p: ProcessContext, b: BlockContext) {
    const parsed = b.items.get("block-parsed") as {
      transactions: readonly (ParsedTransaction & {outcome: string})[];
    };
    const tx = parsed.transactions.flatMap(t => {
      if (t.kind !== "regular" || !Array.isArray(t.identifiers)) return [];
      const world = t.segments.some(s => s.calls.some(c => hex(c.address) === b.settings.bases));
      return [{ hash: hex(t.hash), ids: t.identifiers.map(hex), outcome: t.outcome, world }];
    });
    view(p).receive({ kind: "parsed", ...header(b), tx });
  },
  async "on-rollback"(p: ProcessContext, dropped: Header[]) {
    for (const b of dropped) view(p).receive({ kind: "drop", ...header(b) });
  },
  async "on-finalized"(p: ProcessContext, b: Header) {
    view(p).receive({ kind: "final", ...header(b) });
  },
  async "on-after-db-write"(p: ProcessContext, b: Header) {
    view(p).receive({ kind: "commit", ...header(b) });
  },
};

const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
export function previewRoute(area: Area, p: ProcessContext, address: string) {
  return defineRoute({
    area, name: "getPreview", description: "Temporary inclusion hint for a world call. Never an authoritative receipt.",
    http: {method:"GET", path:"/preview"},
    input: z.object({identifier:z.string().regex(/^0x[0-9a-f]{66}$/), after:uintText(64)}),
    output: z.strictObject({address:hash, hint:z.strictObject({
      provisional:z.literal(true), height:uintText(64), blockHash:hash, transactionHash:hash,
      ttlMs:z.int().positive(),
    }).nullable()}),
    async handle({identifier, after}, ctx) {
      const now = performance.now();
      const found = view(p).display(identifier, Number(after > ctx.height ? after : ctx.height), now);
      return { address, hint: found ? {
        provisional:true as const, height:BigInt(found.height), blockHash:found.blockHash,
        transactionHash:found.transactionHash, ttlMs:Math.ceil(found.expires - now),
      } : null };
    },
  });
}

export function openingPreview(area: Area, p: ProcessContext, address: string) {
  return openingRoute(area, address, view(p).worldBlocks);
}
