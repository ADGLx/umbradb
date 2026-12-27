/**
 * The `mod-contracts` module: a contract's state, its deploy record and its MIP-0002 events over the module API, read
 * from core tables. A feature module, not one of the core's: a configuration enables it with
 * `MOD_CONTRACTS.entry(...)`, beside the core modules it needs. The documentation is `docs/mod-contracts.md`.
 *
 * - **Routes**, in the area `contracts`, registered with the core, which checks their inputs and outputs against
 *   their zod schemas (`./schemas.ts`):
 *   - `getState`, `GET /contracts/state`: a contract's state at a height, as its bytes, with the block it was
 *     recorded at and the asked block's hash and protocol version in headers; or as JSON, with the ledger parameters
 *     in force after the asked block too;
 *   - `getStateFields`, `POST /contracts/state`: single values of that state by their paths, read from the nodes on
 *     the paths alone (`./state-fields.ts`);
 *   - `getDeploy`, `GET /contracts/deploy`: where a contract was deployed;
 *   - `getStates`, `GET /contracts/states`: the heights above a given one at which a contract's state was
 *     recorded, with each block's hash and the state's key, for a subscriber that reconnects;
 *   - `getEvents`, `GET /contracts/events`: a contract's MIP-0002 events a page at a time, each with its data
 *     decoded into its type's fields (`./decode.ts`).
 * - **A topic**, `contracts.states` ({@link MOD_CONTRACTS_STATES}): at `on-db-write` of each block, one message per
 *   row of the block's `contract-states` item, in the item's order (the addresses' byte order): the contract's address
 *   and its state's key ({@link stateMessages}). Read from the block item alone: no table is read and no state is
 *   loaded to emit. The topic declares a filter on the message's `address`, which a subscription must give, so the
 *   core sends each subscriber the messages of its contracts only (`../../modules/topic.ts`). The module emits at every
 *   block it writes, knows no subscriber, and leaves delivery to the core.
 * - **A topic**, `contracts.events` ({@link MOD_CONTRACTS_EVENTS}): at `on-db-write` of each block, after its
 *   `states` messages, one message per log of the block's `contract-logs` item, in emission order: the event as
 *   `getEvents` gives it at the same position, with the contract's `address` ({@link eventMessageOf}). The transaction's
 *   hash comes from `block-parsed`, the protocol version from `block-header` (the spec version `core-block-commit`
 *   records for the height), the block's height and hash from the block, and the fields from the decoder, which never
 *   fails: data that does not decode gives `fields: null` and `fieldsError`. Its filter: `address`, required, at most
 *   256 values, and `eventType`, optional, at most the 11 event types.
 * - **One index** on a core table, `contract_logs.logs (contract_address, height, tx_index, log_index)` ({@link
 *   EVENTS_INDEX}), which UmbraDB builds at startup. The deploy and state reads use the tables' own keys.
 * - **Requires** `contract-states` (`core_contract_states.states`), `ledger-state` (the stored nodes a state is read
 *   from), `ledger-parameters` (its process item), `ledger-events` (`contract_deploys`), `contract-logs`,
 *   `block-parsed` (each transaction's hash and outcome), `block-header` (a block's spec version, for the events
 *   topic), `blocks` (hashes, times and the runtimes) and `db` (the process's read-only database, which a state's nodes
 *   are read through once the request's own read ended). Startup refuses it where a provider is missing.
 *   `core-contract-states`, `core-ledger-state` and the contract log modules are off by default and cannot start
 *   mid-chain: an instance serves contracts only if it synced with them from genesis, or was restored from a backup
 *   that did.
 * - **Two settings** (operational): `maxStateBytes`, the most bytes of nodes one state read may take, and of the values
 *   `getStateFields` gives, 16 MiB by default; and `stateCacheBytes`, the most bytes of states, compressed or not, kept
 *   in memory for the next requests, 64 MiB by default and none at 0 (`./sent-states.ts`). The module reads states with
 *   its own `ContractStateReader`.
 * - **Holds no state**: no table and no migration; its callbacks are `on-start-api` and `on-db-write`, which only
 *   emits. It may start at any height. Its routes only read, and it holds no admission, queueing or retry rule.
 * - **Files by role**: `./schemas.ts` the request, answer and message schemas, `./routes.ts` the routes,
 *   `./handlers.ts` what each route answers, `./state-fields.ts` the schemas and the answer of `getStateFields`,
 *   `./sent-states.ts` the states kept to be sent, `./sql.ts` the statements it sends, `./decode.ts` the decoder of an
 *   event's fields, and this file the declaration, its topics and what it emits.
 */

import { CONTRACTS_AREA } from "../../modules/areas.js";
import { z } from "zod";
import { CONTRACT_LOGS_ITEM, type ContractLog, contractLogsItemOf } from "../../backbone/contract-logs/contract-logs.js";
import { LOG_EVENT_TYPES } from "../../backbone/contract-logs/sql.js";
import { blockHeaderOf } from "../../backbone/core-block-commit/core-block-commit.js";
import { BLOCK_PARSED_ITEM, type BlockTransaction, blockParsedItemOf } from "../../backbone/core-block-parsed/core-block-parsed.js";
import { CONTRACT_STATES_ITEM, contractStatesItemOf } from "../../backbone/core-contract-states/core-contract-states.js";
import type { ContractStateRow } from "../../backbone/core-contract-states/sql.js";
import { ContractStateReader, DEFAULT_CACHE_BYTES } from "../../backbone/core-contract-states/read.js";
import { readStateFields } from "../../backbone/core-contract-states/fields.js";
import { LEDGER_PARAMETERS_ITEM, ledgerParameterReaderOf } from "../../backbone/core-ledger-parameters/core-ledger-parameters.js";
import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../backbone/core-ledger-state/core-ledger-state.js";
import type { ReadOnlyDatabase } from "../../db/api.js";
import { type BlockContext, defineModule, type ProcessContext } from "../../modules/declaration.js";
import { defineTopic } from "../../modules/topic.js";
import { eventJson, hex0x } from "./handlers.js";
import { routesOf } from "./routes.js";
import { EventMessage, MAX_FILTER_ADDRESSES, StateMessage } from "./schemas.js";
import { SentStates } from "./sent-states.js";

/** The module's id. */
export const MOD_CONTRACTS_ID = "mod-contracts";

/** The default of `maxStateBytes`: 16 MiB. */
export const DEFAULT_MAX_STATE_BYTES = 16 * 1024 * 1024;

/**
 * The module's settings: `maxStateBytes`, the most bytes of nodes one state read may take, and `stateCacheBytes`, the
 * most bytes of states, compressed or not, kept in memory (0 for none).
 */
export const settingsSchema = z.object({
  maxStateBytes: z.int().min(1).default(DEFAULT_MAX_STATE_BYTES).meta({ kind: "operational" }),
  stateCacheBytes: z.int().min(0).default(DEFAULT_CACHE_BYTES).meta({ kind: "operational" }),
});
export type ModContractsSettings = z.output<typeof settingsSchema>;

/** The settings of the module's last revision in `p`. */
export function settingsOf(p: ProcessContext): ModContractsSettings {
  return settingsSchema.parse(p.revisions.at(-1)?.settings ?? {});
}

/** The index `getEvents` reads a contract's logs in order with: `contract_logs.logs (contract_address, height, tx_index, log_index)`. */
export const EVENTS_INDEX = Object.freeze({ item: CONTRACT_LOGS_ITEM, table: "logs", columns: ["contract_address", "height", "tx_index", "log_index"] });

/** The topic `contracts.states`: its message, and its filter on the message's `address`, which a subscription must give. */
export const MOD_CONTRACTS_STATES = defineTopic(CONTRACTS_AREA, "states", StateMessage, {
  description:
    "A contract whose state the block recorded, with the state's key, for the contracts a subscription names. To catch up from S, the last height applied, read getStates with since=S, keep the rows at or below H, the height of the subscribed answer, and apply frames from H + 1 only.",
  filter: { address: { max: MAX_FILTER_ADDRESSES } },
  indexBy: "address",
});

/** The messages of a block's `contract-states` rows: one per row, in the rows' order, its address and state key. */
export function stateMessages(rows: readonly ContractStateRow[]): StateMessage[] {
  return rows.map((row) => ({ address: hex0x(row.address), stateKey: hex0x(row.stateKey) }));
}

/** The topic `contracts.events`: its message, and its filter on `address`, required, and on `eventType`, optional. */
export const MOD_CONTRACTS_EVENTS = defineTopic(CONTRACTS_AREA, "events", EventMessage, {
  description:
    "A MIP-0002 event a contract logged, as getEvents gives it with the contract's address, for the contracts (and optionally the event types) a subscription names. To catch up from S, the last height applied, read getEvents with fromHeight=S+1 and toHeight=H, the height of the subscribed answer, and apply frames from H + 1 only.",
  filter: { address: { max: MAX_FILTER_ADDRESSES }, eventType: { optional: true, max: LOG_EVENT_TYPES.length } },
  indexBy: "address",
});

/** What a block gives each of its events beside the log: the block, its transactions and its spec version. */
export interface EventBlock {
  readonly height: bigint;
  readonly hash: Uint8Array;
  readonly transactions: readonly Pick<BlockTransaction, "hash">[];
  readonly specVersion: number;
}

/** What `b` gives each of its events (see {@link EventBlock}): its `block-parsed` and `block-header` items and itself. */
export function eventBlockOf(b: BlockContext): EventBlock {
  return { height: b.height, hash: b.hash, transactions: blockParsedItemOf(b, MOD_CONTRACTS_ID).transactions, specVersion: blockHeaderOf(b).specVersion };
}

/**
 * The message of `log`, a log of `block`: the `getEvents` item of the log's stored row, with the contract's address.
 * Throws when the log's transaction is not among the block's, which the log's provider never gives.
 */
export function eventMessageOf(block: EventBlock, log: ContractLog): EventMessage {
  const transaction = block.transactions[log.transaction];
  if (transaction === undefined) {
    throw new Error(`block ${block.height}: a contract log names transaction ${log.transaction}, and block-parsed holds ${block.transactions.length}`);
  }
  const event = eventJson({
    height: block.height,
    txIndex: log.transaction,
    logIndex: log.index,
    entryPoint: log.entryPoint,
    logicalSegment: log.logicalSegment,
    physicalSegment: log.physicalSegment,
    version: log.version,
    eventType: log.eventType,
    data: log.data,
    txHash: transaction.hash,
    blockHash: block.hash,
    specVersion: block.specVersion,
  });
  return { address: hex0x(log.address), ...event };
}

/** The `mod-contracts` module. */
export const MOD_CONTRACTS = defineModule({
  id: MOD_CONTRACTS_ID,
  version: "0.10.0",
  requires: [CONTRACT_STATES_ITEM, LEDGER_STATE_ITEM, LEDGER_PARAMETERS_ITEM, LEDGER_EVENTS_ITEM, CONTRACT_LOGS_ITEM, BLOCK_PARSED_ITEM, "block-header", "blocks", "db"],
  provides: [],
  startsMidChain: true,
  configSchema: settingsSchema,
  migrations: [],
  tableIndexes: [EVENTS_INDEX],
  topics: [MOD_CONTRACTS_STATES, MOD_CONTRACTS_EVENTS],
  points: {
    async "on-start-api"(p, api) {
      const { maxStateBytes, stateCacheBytes } = settingsOf(p);
      // The states are kept in the forms they are sent in, not by their reader.
      const reader = new ContractStateReader({ maxBytes: maxStateBytes, cacheBytes: 0 });
      const sent = new SentStates(stateCacheBytes, (ref, signal) => reader.rebuild(p.items.get("db") as ReadOnlyDatabase, ref, signal));
      const { getState, getStateFields, getDeploy, getStates, getEvents } = routesOf({
        states: {
          locate: (read, address, height) => reader.locate(read, address, height),
          bytes: (ref, gzip, signal) => sent.bytes(ref, gzip, signal),
          fields: (read, ref, paths) => readStateFields(read, ref.key, paths, maxStateBytes),
        },
        parametersAt: (height, read) => ledgerParameterReaderOf(p).at(height, read),
      });
      api.binaryRoute(getState);
      api.route(getStateFields);
      api.route(getDeploy);
      api.route(getStates);
      api.route(getEvents);
    },
    async "on-db-write"(_p, b, _w, topics) {
      for (const message of stateMessages(contractStatesItemOf(b))) topics.emit(MOD_CONTRACTS_STATES, message);
      const logs = contractLogsItemOf(b, MOD_CONTRACTS_ID);
      if (logs.length === 0) return;
      const block = eventBlockOf(b);
      for (const log of logs) topics.emit(MOD_CONTRACTS_EVENTS, eventMessageOf(block, log));
    },
  },
});
