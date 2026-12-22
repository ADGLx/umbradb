import { previewHooks, previewRoute, openingPreview } from "./provisional/live.ts";
import { z } from "zod";
import { defineArea, defineModule, defineRoute, defineTopic, RouteError, sharedContractStateReader, uintText } from "umbradb";
import { decoder } from "./decoder.ts";
import { mapKey } from "./key.ts";

const area = defineArea({ name: "dominion", description: "Public Base Command v10 state." });
const hash = z.string().regex(/^0x[0-9a-f]{64}$/);
const settings = z.object({ bases: hash.meta({ kind: "operational" }) });
const hex = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");
const changes = defineTopic(area, "world", z.strictObject({ address: hash, stateKey: hash }));

// Use the persisted state trie as the index. Only load/decode once per hot root.
export function worldRoute(address: string, reader = sharedContractStateReader()) {
  const lookup = decoder();
  return defineRoute({
    area, name: "getRecord", description: "One public record at a committed height. Missing entries return null.",
    http: { method: "GET", path: "/record" },
    input: z.object({
      kind: z.enum(["account", "receipt", "deposit", "site", "troop", "economy"]),
      id: z.string().max(66).optional(), height: uintText(64).optional(),
    }),
    output: z.strictObject({
      address: hash, height: uintText(64), stateHeight: uintText(64), stateKey: hash,
      record: z.record(z.string(), z.string()).nullable(),
    }),
    async handle({ kind, id, height }, ctx) {
      try {
        if (kind !== "economy") mapKey(kind === "site", id ?? "");
        else if (id !== undefined) throw Error();
      } catch { throw new RouteError("invalid-argument", "invalid-id", "Expected the key for the selected record kind"); }
      const at = height ?? ctx.height;
      if (at > ctx.height) throw new RouteError("out-of-range", "height-ahead", "Height is above the committed tip");
      const ref = await reader.locate(ctx.read, Buffer.from(address.slice(2), "hex"), at);
      if (!ref) throw new RouteError("not-found", "world-missing", "No world at this height");
      if (ref.ledger !== "v9") throw new RouteError("invalid-argument", "unsupported-ledger", "Base v10 requires ledger v9");
      const key = hex(ref.key);
      return { address, height: at, stateHeight: ref.height, stateKey: key, record: await lookup(key, () => reader.load(ctx.read, ref), kind, id) };
    },
  });
}

export const MOD_DOMINION = defineModule({
  id: "mod-dominion", version: "1.0.0",
  requires: ["contract-states", "ledger-state", "blocks", "block-parsed"],
  startsMidChain: true, provides: [], configSchema: settings, migrations: [], topics: [changes],
  points: {
    ...previewHooks,
    async "on-start-api"(p, api) {
      const address = settings.parse(p.revisions.at(-1)?.settings).bases;
      api.route(worldRoute(address));
      api.route(previewRoute(area, p, address));
      api.route(openingPreview(area, p, address));
    },
    async "on-db-write"(_p, b, _w, topics) {
      const rows = b.items.get("contract-states") as readonly { address: Uint8Array; stateKey: Uint8Array }[];
      for (const row of rows) {
        const address = hex(row.address);
        if (address === b.settings.bases) topics.emit(changes, { address, stateKey: hex(row.stateKey) });
      }
    },
  },
});
