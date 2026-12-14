/**
 * The `mod-unshielded` module: an address's unshielded outputs over the module API, for a wallet that syncs by
 * address. A feature module, not one of the core's: a configuration enables it with
 * `MOD_UNSHIELDED.entry(...)`, beside `CORE_UNSHIELDED`'s entry. The documentation is `docs/mod-unshielded.md`.
 *
 * - **Two routes**, under the module's namespace, registered with the core, which checks their inputs and outputs
 *   against their zod schemas (`./schemas.ts`):
 *   - `getOutputs`, `GET /mod-unshielded/v1/outputs`: every output of an address, spent or not, in creation order;
 *   - `getChanges`, `GET /mod-unshielded/v1/changes`: the address's outputs created above a height or spent above it
 *     (one created and spent above it comes twice, the same row).
 * - **One topic**, `mod-unshielded.changes`: for each block, one message per address the block touched, with the
 *   address's spent and created outputs in the ledger's order ({@link changeMessages}). It declares a filter on the
 *   message's `address`, so a subscriber names its addresses and the core sends it only their messages
 *   (`../../modules/topic.ts`). The module emits every message and knows no subscriber.
 * - **Addresses** are Midnight's unshielded address text, Bech32m (`../../helpers/bech32m.ts`): `mn_addr1…` on
 *   Mainnet and `mn_addr_<network>1…` elsewhere, in a request, in a subscription's filter and in a message. The
 *   network is the core's `network` setting ({@link addressPrefixOf}); on a `custom` network the module's one
 *   setting, `networkId`, names it.
 * - **Requires** `core-unshielded`'s table item `unshielded-outputs` (`core_unshielded.outputs`) and its block item
 *   `unshielded-changes`, the core's `blocks` (each output's block time, and a pass's block hash) and `config` (the
 *   network).
 * - **Holds no state**: no table and no migration. Added to a database whose indexer already ran, it answers
 *   as if it had run from the start, since `core-unshielded`'s table covers the chain from height 0.
 * - **Files by role**: `./schemas.ts` the request, answer, cursor and message schemas, `./routes.ts` the routes,
 *   `./handlers.ts` what each route answers, and `./sql.ts` every statement it sends.
 */

import { z } from "zod";
import { UNSHIELDED_CHANGES_ITEM, UNSHIELDED_OUTPUTS_ITEM, type UnshieldedBlockChange, unshieldedChangesItemOf } from "../../backbone/core-unshielded/core-unshielded.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { CORE_ENTRY_ID } from "../../config/entries.js";
import type { CheckedConfig } from "../../config/validate.js";
import { encodeUnshieldedAddress, NETWORK_ID_PATTERN, unshieldedAddressPrefix } from "../../helpers/bech32m.js";
import { defineModule, type ProcessContext } from "../../modules/declaration.js";
import { defineTopic } from "../../modules/topic.js";
import { hex0x } from "./handlers.js";
import { routesOf } from "./routes.js";
import { type ChangeRow, ChangesMessage, MAX_FILTER_ADDRESSES, MAX_MESSAGE_CHANGES } from "./schemas.js";

/** The module's id. */
export const MOD_UNSHIELDED_ID = "mod-unshielded";

/** The topic's name: served as `mod-unshielded.changes`. */
export const CHANGES_TOPIC = "changes";

/** The core's network setting for a network no build knows the identifier of. */
const CUSTOM_NETWORK = "custom";

/**
 * The module's settings: `networkId`, the network identifier unshielded addresses carry (`mn_addr_<networkId>1…`),
 * given on a `custom` network and only there. On the known networks the identifier is the core's `network`.
 */
const settingsSchema = z.object({
  networkId: z.string().regex(NETWORK_ID_PATTERN, { error: "expected a network identifier: lowercase letters, digits and hyphens" }).optional().meta({ kind: "operational" }),
});

/**
 * The prefix of unshielded addresses for the core setting `network` and the module's setting `networkId`: the
 * network's own on a known network (`mn_addr` on mainnet, `mn_addr_<network>` on the others), `networkId`'s on a
 * `custom` one. Throws when a `custom` network has no `networkId`, and when a known network is given one.
 */
export function addressPrefix(network: string, networkId: string | undefined): string {
  if (network === CUSTOM_NETWORK) {
    if (networkId === undefined) {
      throw new Error(`${MOD_UNSHIELDED_ID}: on a custom network its setting networkId is required: the network identifier unshielded addresses carry (mn_addr_<networkId>1…)`);
    }
    return unshieldedAddressPrefix(networkId);
  }
  if (networkId !== undefined) {
    throw new Error(`${MOD_UNSHIELDED_ID}: its setting networkId is given only with the network custom: the addresses of ${network} carry the network's own identifier`);
  }
  return unshieldedAddressPrefix(network);
}

/** Each process context's prefix, worked out once. */
const PREFIXES = new WeakMap<ProcessContext, string>();

/**
 * The prefix of unshielded addresses in the process of `p`: from the core's `network` (the `config` item) and the
 * module's own `networkId` ({@link addressPrefix}).
 */
export function addressPrefixOf(p: ProcessContext): string {
  const held = PREFIXES.get(p);
  if (held !== undefined) return held;
  const config = p.items.get("config") as Pick<CheckedConfig, "entries"> | undefined;
  const network = config?.entries.find((entry) => entry.id === CORE_ENTRY_ID && entry.buildVersion)?.settings?.network;
  if (typeof network !== "string") throw new Error(`${MOD_UNSHIELDED_ID} ran without the core's network setting (the config item), which it requires`);
  const networkId = p.revisions.at(-1)?.settings.networkId;
  const prefix = addressPrefix(network, typeof networkId === "string" ? networkId : undefined);
  PREFIXES.set(p, prefix);
  return prefix;
}

/** The topic `mod-unshielded.changes`: its message, and its filter on the message's `address`. */
export const MOD_UNSHIELDED_CHANGES = defineTopic(CHANGES_TOPIC, ChangesMessage, {
  description: "One address's unshielded outputs spent and created by a block, for the addresses a subscription names.",
  filter: { address: { max: MAX_FILTER_ADDRESSES } },
  indexBy: "address",
});

/**
 * The messages of a block's applied changes on the network whose addresses have `prefix`: one per address the block
 * touched, in the order the block first touched them, each with the address's text and its spent and created outputs
 * in the block's order. An address with more than
 * {@link MAX_MESSAGE_CHANGES} changes gets a message that carries none and says so (`incompleteResponse`). No change gives
 * no message.
 */
export function changeMessages(prefix: string, changes: readonly UnshieldedBlockChange[]): ChangesMessage[] {
  const byAddress = new Map<string, { spent: ChangeRow[]; created: ChangeRow[] }>();
  for (const change of changes) {
    const address = encodeUnshieldedAddress(prefix, change.owner);
    let rows = byAddress.get(address);
    if (rows === undefined) byAddress.set(address, (rows = { spent: [], created: [] }));
    (change.kind === "spent" ? rows.spent : rows.created).push({
      intentHash: hex0x(change.intentHash),
      outputNo: change.outputNo,
      tokenType: hex0x(change.tokenType),
      value: change.value,
      txIndex: change.txIndex,
    });
  }
  return [...byAddress].map(([address, { spent, created }]) =>
    spent.length + created.length > MAX_MESSAGE_CHANGES ? { address, incompleteResponse: true, spent: [], created: [] } : { address, spent, created },
  );
}

/** The `mod-unshielded` module. */
export const MOD_UNSHIELDED = defineModule({
  id: MOD_UNSHIELDED_ID,
  version: UMBRADB_VERSION,
  requires: [UNSHIELDED_OUTPUTS_ITEM, UNSHIELDED_CHANGES_ITEM, "blocks", "config"],
  provides: [],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  topics: [MOD_UNSHIELDED_CHANGES],
  points: {
    async "on-start-api"(p, api) {
      // The first point that sees the config item: a network the module cannot name addresses for stops the start here.
      const { getOutputs, getChanges } = routesOf(addressPrefixOf(p));
      api.route(getOutputs);
      api.route(getChanges);
    },
    async "on-db-write"(p, b, _w, topics) {
      const changes = unshieldedChangesItemOf(b);
      if (changes.length === 0) return;
      for (const message of changeMessages(addressPrefixOf(p), changes)) topics.emit(MOD_UNSHIELDED_CHANGES, message);
    },
  },
});
