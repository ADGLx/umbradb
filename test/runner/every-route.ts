import { readdirSync, readFileSync } from "node:fs";
import type { z } from "zod";
import { parametersRoute } from "../../src/backbone/core-ledger-parameters/routes.js";
import { CONFIDENTIAL_HOLDINGS_ITEM } from "../../src/features/confidential-holdings/confidential-holdings.js";
import { HoldingsHub } from "../../src/features/confidential-holdings/hub.js";
import { HOLDINGS_EVM_RPC } from "../../src/features/holdings-evm-rpc/holdings-evm-rpc.js";
import { HOLDINGS_REST_API } from "../../src/features/holdings-rest-api/holdings-rest-api.js";
import { routesOf as chainRoutes } from "../../src/features/mod-chain/routes.js";
import { routesOf as contractsRoutes } from "../../src/features/mod-contracts/routes.js";
import { routesOf as unshieldedRoutes } from "../../src/features/mod-unshielded/routes.js";
import { ROUTES as TOKEN_ROUTES } from "../../src/features/token-metadata-api/routes.js";
import type { ApiRegistry, ModuleDeclaration, ProcessContext } from "../../src/modules/declaration.js";
import type { AnyBinaryRoute, AnyRoute } from "../../src/modules/route.js";

const unused = (): never => {
  throw new Error("no handler runs here");
};

/** The routes `module` registers, `items` its process items. */
async function registered(module: ModuleDeclaration, items: ReadonlyMap<string, unknown>): Promise<AnyRoute[]> {
  const routes: AnyRoute[] = [];
  const api = { route: (route: AnyRoute) => routes.push(route), http: () => {} } as unknown as ApiRegistry;
  await module.points["on-start-api"]?.({ items, revisions: [{ settings: {} }] } as unknown as ProcessContext, api);
  return routes;
}

/** The schema of the JSON each route of `src` answers, by the route's id. */
export async function everyAnswerSchema(): Promise<Map<string, z.ZodType>> {
  const hub = new Map([[CONFIDENTIAL_HOLDINGS_ITEM, new HoldingsHub({} as never)]]);
  const routes: readonly (AnyRoute | AnyBinaryRoute)[] = [
    parametersRoute(unused),
    ...Object.values(chainRoutes({ segments: true, firstHeight: 0n, provided: () => true, addressPrefix: "mn_addr", rebuildState: unused })),
    ...Object.values(contractsRoutes({ states: unused, parametersAt: unused } as never)),
    ...Object.values(unshieldedRoutes("mn_addr")),
    ...TOKEN_ROUTES,
    ...(await registered(HOLDINGS_REST_API as ModuleDeclaration, hub)),
    ...(await registered(HOLDINGS_EVM_RPC as ModuleDeclaration, hub)),
  ];
  return new Map(routes.map((route) => [`${route.area.name}.${route.name}`, ("output" in route ? route.output : route.json) as z.ZodType]));
}

/** How many routes that answer JSON `src` declares: each `defineRoute`, and each binary route's `json`. */
export function declaredRoutes(): number {
  const src = new URL("../../src/", import.meta.url);
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
  return files.flatMap((file) => readFileSync(new URL(file, src), "utf8").match(/^[^*\n]*\bdefineRoute\(\{$|^\s+json: [A-Z]\w+,$/gm) ?? []).length;
}
