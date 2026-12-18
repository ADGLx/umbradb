/**
 * The `mod-unshielded` module: an address's unshielded outputs over the module API, for a wallet that syncs by
 * address. A feature module, not one of the core's: a configuration enables it with
 * `MOD_UNSHIELDED.entry(...)`, beside `CORE_UNSHIELDED`'s entry. The documentation is `docs/mod-unshielded.md`.
 *
 * - **Two routes**, in the area `unshielded`, registered with the core, which checks their inputs and outputs
 *   against their zod schemas (`./schemas.ts`):
 *   - `getOutputs`, `GET /unshielded/outputs`: every output of an address, spent or not, in creation order;
 *   - `getChanges`, `GET /unshielded/changes`: the address's outputs created above a height or spent above it
 *     (one created and spent above it comes twice, the same row).
 * - **One topic**, `unshielded.changes`: for each block, one message per address the block touched, with the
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
 * - **May use** `core-dust-generations`' `dust-generations`, for each row's `registeredForDustGeneration` (`./dust.ts`),
 *   with an index on `first_coins (initial_nonce)`, and the block's `ledger-version`, for the topic's Dust era. Where
 *   `core-dust-generations` does not run, the flag is null.
 * - **Holds no state**: no table and no migration. Added to a database whose indexer already ran, it answers
 *   as if it had run from the start, since `core-unshielded`'s table covers the chain from height 0.
 * - **Files by role**: `./schemas.ts` the request, answer, cursor and message schemas, `./routes.ts` the routes,
 *   `./handlers.ts` what each route answers, and `./sql.ts` every statement it sends.
 */

import { UNSHIELDED_AREA } from "../../modules/areas.js";
import { z } from "zod";
import { DUST_GENERATIONS_ITEM, dustGenerationsItemOf } from "../../backbone/core-dust-generations/core-dust-generations.js";
import { ledgerVersionOf } from "../../backbone/core-block-commit/core-block-commit.js";
import { LedgerEras } from "../../backbone/core-block-commit/ledger-eras.js";
import { UNSHIELDED_CHANGES_ITEM, UNSHIELDED_OUTPUTS_ITEM, type UnshieldedBlockChange, unshieldedChangesItemOf } from "../../backbone/core-unshielded/core-unshielded.js";
import { UMBRADB_VERSION } from "../../config/build.js";
import { CORE_ENTRY_ID } from "../../config/entries.js";
import type { CheckedConfig } from "../../config/validate.js";
import type { BlockWriteHandle } from "../../db/api.js";
import { encodeUnshieldedAddress, NETWORK_ID_PATTERN, unshieldedAddressPrefix } from "../../helpers/bech32m.js";
import type { LedgerName } from "../../ledger/types.js";
import { type BlockContext, defineModule, type ProcessContext } from "../../modules/declaration.js";
import { defineTopic } from "../../modules/topic.js";
import { dustRegistrations } from "./dust.js";
import { hex0x } from "./handlers.js";
import { routesOf } from "./routes.js";
import { type ChangeRow, ChangesMessage, MAX_FILTER_ADDRESSES, MAX_MESSAGE_CHANGES } from "./schemas.js";

/** The module's id. */
export const MOD_UNSHIELDED_ID = "mod-unshielded";

/** The topic's name: served as `unshielded.changes`. */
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

/** The topic `unshielded.changes`: its message, and its filter on the message's `address`. */
export const MOD_UNSHIELDED_CHANGES = defineTopic(UNSHIELDED_AREA, CHANGES_TOPIC, ChangesMessage, {
  description: "One address's unshielded outputs spent and created by a block, for the addresses a subscription names.",
  filter: { address: { max: MAX_FILTER_ADDRESSES } },
  indexBy: "address",
});

/**
 * The messages of a block's applied changes on the network whose addresses have `prefix`: one per address the block
 * touched, in the order the block first touched them, each with the address's text and its spent and created outputs
 * in the block's order. An address with more than
 * {@link MAX_MESSAGE_CHANGES} changes gets a message that carries none and says so (`incompleteResponse`). No change gives
 * no message. `registered` gives each change's Dust registration, in order; without it every row's is null.
 */
export function changeMessages(prefix: string, changes: readonly UnshieldedBlockChange[], registered?: readonly boolean[]): ChangesMessage[] {
  const byAddress = new Map<string, { spent: ChangeRow[]; created: ChangeRow[] }>();
  for (const [i, change] of changes.entries()) {
    const address = encodeUnshieldedAddress(prefix, change.owner);
    let rows = byAddress.get(address);
    if (rows === undefined) byAddress.set(address, (rows = { spent: [], created: [] }));
    (change.kind === "spent" ? rows.spent : rows.created).push({
      intentHash: hex0x(change.intentHash),
      outputNo: change.outputNo,
      tokenType: hex0x(change.tokenType),
      value: change.value,
      txIndex: change.txIndex,
      registeredForDustGeneration: registered?.[i] ?? null,
    });
  }
  return [...byAddress].map(([address, { spent, created }]) =>
    spent.length + created.length > MAX_MESSAGE_CHANGES ? { address, incompleteResponse: true, spent: [], created: [] } : { address, spent, created },
  );
}

/** The ledger eras each process holds for the topic, kept current block by block (`ledger-eras.ts`). */
const ERAS = new WeakMap<ProcessContext, LedgerEras>();

/** The first height of block `b`'s Dust era: read before the block may be stored, so the block's version is observed. */
async function blockEraStart(p: ProcessContext, b: BlockContext, w: BlockWriteHandle): Promise<bigint> {
  let eras = ERAS.get(p);
  if (!b.continues || eras === undefined) {
    eras = await LedgerEras.read(w, b.height - 1n);
    ERAS.set(p, eras);
  }
  eras.observe(b.height, ledgerVersionOf(b) as LedgerName);
  return eras.eraStart(b.height) as bigint;
}

/** The `mod-unshielded` module. */
export const MOD_UNSHIELDED = defineModule({
  id: MOD_UNSHIELDED_ID,
  version: UMBRADB_VERSION,
  requires: [UNSHIELDED_OUTPUTS_ITEM, UNSHIELDED_CHANGES_ITEM, "blocks", "config"],
  mayUse: [DUST_GENERATIONS_ITEM, "ledger-version"],
  provides: [],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  topics: [MOD_UNSHIELDED_CHANGES],
  tableIndexes: [{ item: DUST_GENERATIONS_ITEM, table: "first_coins", columns: ["initial_nonce"] }],
  points: {
    async "on-start-api"(p, api) {
      // The first point that sees the config item: a network the module cannot name addresses for stops the start here.
      const { getOutputs, getChanges } = routesOf(addressPrefixOf(p), p.provided(DUST_GENERATIONS_ITEM));
      api.route(getOutputs);
      api.route(getChanges);
    },
    async "on-db-write"(p, b, w, topics) {
      const changes = unshieldedChangesItemOf(b);
      // Observed on every block, changes or not, so the held eras have no gap.
      const eraStart = p.provided(DUST_GENERATIONS_ITEM) ? await blockEraStart(p, b, w) : undefined;
      if (changes.length === 0) return;
      // The block's own first coins may not be stored yet, so they are passed as known.
      const registered =
        eraStart === undefined ? undefined : await dustRegistrations(w, changes, eraStart, dustGenerationsItemOf(b).firstCoins.map((coin) => coin.initialNonce));
      for (const message of changeMessages(addressPrefixOf(p), changes, registered)) topics.emit(MOD_UNSHIELDED_CHANGES, message);
    },
  },
});
