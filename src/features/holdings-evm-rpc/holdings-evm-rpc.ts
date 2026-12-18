/**
 * The `holdings-evm-rpc` module: a `confidential-holdings` session's holdings in MetaMask, as ERC-20 tokens on one
 * custom network. A dapp opens the session (`holdings-rest-api`), then:
 *
 * - `POST /evm-rpc/bind` with `{ token, address }` binds the session to the EVM address whose balances it
 *   shows, and answers the network to add to MetaMask, whose RPC URL carries the token.
 * - `POST /evm-rpc/tokens` with `{ token }` lists the session's tokens, for `wallet_watchAsset`.
 * - `POST /evm-rpc/rpc/:token` answers MetaMask's JSON-RPC (`./rpc.ts`). A wallet takes only a URL, so
 *   this token is in a path, which access logs may keep; the two routes above take it in the body.
 *
 * Each asset is one token (`./tokens.ts`); `balanceOf` answers the bound address's amount and 0 for any other.
 * Block numbers are Midnight heights. What the module keeps for a session goes when the session closes.
 */

import { EVM_RPC_AREA } from "../../modules/areas.js";
import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { ReadHandle, RequestWrites } from "../../db/api.js";
import { defineModule } from "../../modules/declaration.js";
import { type AnyRoute, defineRoute, RouteError } from "../../modules/route.js";
import { CONFIDENTIAL_HOLDINGS_ITEM, holdingsHubOf } from "../confidential-holdings/confidential-holdings.js";
import type { HoldingsHub, SourcedHolding } from "../confidential-holdings/hub.js";
import { HoldingsRefusal } from "../confidential-holdings/source.js";
import { answerRpc, RPC_ERRORS, type RpcContext, RpcRefusal } from "./rpc.js";
import { type Attached, evmAttachment } from "./attachment.js";
import { blockAt, earliestHeight } from "./sql.js";
import { amountsOf, SeenTokens } from "./tokens.js";

export const HOLDINGS_EVM_RPC_ID = "holdings-evm-rpc";

const OPERATIONAL = { kind: "operational" } as const;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const settingsSchema = z.object({
  /** The network's EIP-155 chain id: one no listed chain uses. The default is 1337speak for "sealed" (aka mainnet). */
  chainId: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(0x5EA1ED).meta(OPERATIONAL),
  chainName: z.string().min(1).max(64).default("Midnight").meta(OPERATIONAL),
  /** The network's native currency, which every account holds none of. MetaMask takes a symbol of 2 to 6 characters. */
  nativeCurrency: z
    .object({ name: z.string().min(1).max(64), symbol: z.string().min(2).max(6), decimals: z.literal(18) })
    .default({ name: "Dust", symbol: "DUST", decimals: 18 })
    .meta(OPERATIONAL),
  /** The public base URL of the module API (`https://host`), for the RPC URL `bind` answers; null answers the path. */
  publicUrl: z
    .string()
    .regex(/^https?:\/\/[^\s/?#]+(?:\/[^\s?#]*)?$/, { error: "expected an http or https URL without query or fragment" })
    .nullable()
    .default(null)
    .meta(OPERATIONAL),
});

type Settings = z.output<typeof settingsSchema>;

const ATTACHMENT = evmAttachment(HOLDINGS_EVM_RPC_ID);

/** The module's attachment to the session; throws the hub's refusal when it is not open. */
function attachedTo(hub: HoldingsHub, token: string): Attached {
  return hub.attachment(token, ATTACHMENT) ?? { holder: null, seen: new SeenTokens(), last: null };
}

/** The session's holdings at `height`, adding their assets to its tokens. */
async function holdingsAt(
  hub: HoldingsHub,
  token: string,
  attached: Attached,
  read: ReadHandle,
  height: bigint,
  writes: RequestWrites,
): Promise<readonly SourcedHolding[]> {
  if (attached.last?.height === height) return attached.last.holdings;
  const holdings = await hub.holdings(token, read, height, writes);
  const added = attached.seen.add(holdings);
  attached.last = { height, holdings };
  // Attached again only when what is kept changed; the cache rides along in memory.
  if (added || hub.attachment(token, ATTACHMENT) !== attached) hub.attach(token, ATTACHMENT, attached, writes);
  return holdings;
}

/** A hub refusal as the route error it is; anything else is a bug and is thrown on. */
async function answering<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HoldingsRefusal) throw new RouteError(error.kind, error.code, error.message);
    throw error;
  }
}

const rpcPathOf = (token: string): string => `/${EVM_RPC_AREA.name}/rpc/${token}`;

const token = z.string().min(1).max(64);

function routes(hub: HoldingsHub, settings: Settings): AnyRoute[] {
  return [
    defineRoute({
      area: EVM_RPC_AREA,
      name: "bind",
      description: "Binds a session to the EVM address whose balances it shows, and answers the network to add to MetaMask.",
      input: z.object({ token, address: z.string().regex(EVM_ADDRESS, { error: "expected a 20-byte hex address" }) }),
      output: z.strictObject({
        /** The RPC URL, or null when the module has no `publicUrl`: then prefix `rpcPath` yourself. */
        rpcUrl: z.string().nullable(),
        rpcPath: z.string(),
        chainId: z.string(),
        chainName: z.string(),
        nativeCurrency: z.strictObject({ name: z.string(), symbol: z.string(), decimals: z.int() }),
      }),
      http: { method: "POST", path: "/bind" },
      handle: ({ token, address }, { queueWrite }) =>
        answering(async () => {
          const attached = attachedTo(hub, token);
          attached.holder = new Uint8Array(Buffer.from(address.slice(2), "hex"));
          hub.attach(token, ATTACHMENT, attached, { queueWrite });
          const rpcPath = rpcPathOf(token);
          return {
            rpcUrl: settings.publicUrl === null ? null : `${settings.publicUrl.replace(/\/+$/, "")}${rpcPath}`,
            rpcPath,
            chainId: `0x${settings.chainId.toString(16)}`,
            chainName: settings.chainName,
            nativeCurrency: settings.nativeCurrency,
          };
        }),
    }),
    defineRoute({
      area: EVM_RPC_AREA,
      name: "tokens",
      description: "Lists the tokens a session shows, each with its address, asset, name, symbol and decimals.",
      input: z.object({ token }),
      output: z.strictObject({
        tokens: z.array(z.strictObject({ address: z.string(), asset: z.string(), name: z.string(), symbol: z.string(), decimals: z.int() })),
      }),
      http: { method: "POST", path: "/tokens" },
      handle: ({ token }, { read, height, queueWrite }) =>
        answering(async () => {
          const attached = attachedTo(hub, token);
          await holdingsAt(hub, token, attached, read, height, { queueWrite });
          return { tokens: attached.seen.all().map(({ address, asset, metadata }) => ({ address, asset, ...metadata })) };
        }),
    }),
  ];
}

export const HOLDINGS_EVM_RPC = defineModule({
  id: HOLDINGS_EVM_RPC_ID,
  version: UMBRADB_VERSION,
  requires: [CONFIDENTIAL_HOLDINGS_ITEM, "blocks", "chain-identity"],
  provides: [],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  points: {
    async "on-start-api"(p, api) {
      const hub = holdingsHubOf(p);
      hub.registerAttachment(ATTACHMENT);
      const settings = settingsSchema.parse(p.revisions.at(-1)?.settings);
      for (const route of routes(hub, settings)) api.route(route);
      api.http("POST", rpcPathOf(":token"), async ({ params, body }, read, writes) => {
        const token = params.token ?? "";
        let attached: Attached;
        try {
          attached = attachedTo(hub, token);
        } catch (error) {
          if (!(error instanceof HoldingsRefusal)) throw error;
          return { status: 404, body: { jsonrpc: "2.0", id: null, error: { code: RPC_ERRORS.server, message: error.message } } };
        }
        const holdings = async (height: bigint) => {
          try {
            return await holdingsAt(hub, token, attached, read, height, writes);
          } catch (error) {
            if (error instanceof HoldingsRefusal) throw new RpcRefusal(RPC_ERRORS.server, error.message);
            throw error;
          }
        };
        const context: RpcContext = {
          chainId: settings.chainId,
          clientVersion: `UmbraDB/${UMBRADB_VERSION}`,
          holder: attached.holder,
          height: read.height,
          async token(address) {
            const hex = `0x${Buffer.from(address).toString("hex")}`;
            // An address not seen yet may be an asset the session holds since: read the holdings once to know.
            if (attached.seen.get(hex) === undefined && read.height !== null) await holdings(read.height);
            const found = attached.seen.get(hex);
            if (found === undefined) return undefined;
            return { metadata: found.metadata, balance: async (height) => amountsOf(await holdings(height)).get(found.asset) ?? 0n };
          },
          block: (at) => blockAt(read, at),
          earliestHeight: () => earliestHeight(read),
        };
        const answer = await answerRpc(body, context);
        return answer === null ? { status: 204, body: undefined } : { status: 200, body: answer };
      });
    },
  },
});
