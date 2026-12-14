/**
 * A block's ledger events as `core-ledger-state` stores them: by kind, each keyed `(height, tx_index, event_index)` with
 * its logical and physical segment (`./sql.ts`).
 *
 * - **The numbering.** An event's `event_index` is its number among its transaction's ledger events in emission order,
 *   from 0, every kind counted except contract logs (which the adapter gives apart, as `vm-logs`), whether or not its
 *   kind is stored here: a Dust event, which only the Dust modules store and only from ledger 9 on, keeps its number
 *   and leaves it unused in these tables. So every stored event has the number the ledger's order gives it, in every
 *   table, with or without the Dust modules ({@link ledgerEventIndexes}).
 * - **The kinds.** A zswap input goes to `zswap_inputs`, a zswap output to `zswap_outputs`, a contract deploy to
 *   `contract_deploys`, and a known kind with no table of its own (`param-change`) to `other_events`, by its place and
 *   kind. The Dust kinds are not stored here. A ledger 8 zswap event is stored as a ledger 9 one. A kind the adapter does
 *   not know never reaches here: the adapter stops the block on it.
 * - **A repeated deploy address.** An address is the hash of a deploy's initial state and nonce, so a chain never
 *   deploys one twice; the unique index on `contract_deploys.contract_address` refuses a second, and the block halts
 *   with `duplicate-contract-address`.
 */

import type { BlockWriteHandle } from "../../db/api.js";
import { UmbraError } from "../../db/errors.js";
import type { LedgerEvent } from "../../ledger/types.js";
import {
  CONTRACT_DEPLOYS_ADDRESS_KEY,
  CONTRACT_DEPLOYS_TABLE,
  type ContractDeployRow,
  type EventPlace,
  insertContractDeploys,
  insertOtherEvents,
  insertZswapInputs,
  insertZswapOutputs,
  type OtherEventRow,
  type ZswapInputRow,
  type ZswapOutputRow,
} from "./sql.js";

/** A block's ledger events stored here, by table. */
export interface LedgerEventRows {
  readonly zswapInputs: readonly ZswapInputRow[];
  readonly zswapOutputs: readonly ZswapOutputRow[];
  readonly contractDeploys: readonly ContractDeployRow[];
  readonly otherEvents: readonly OtherEventRow[];
}

/**
 * The `event_index` of each of `events`, a block's ledger events in emission order: its number among its
 * transaction's events, from 0 (see the module comment).
 */
export function ledgerEventIndexes(events: readonly Pick<LedgerEvent, "transaction">[]): number[] {
  const numbers = new Map<number, number>();
  return events.map((event) => {
    const index = numbers.get(event.transaction) ?? 0;
    numbers.set(event.transaction, index + 1);
    return index;
  });
}

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** `value`, which an event of `kind` at `place` must carry as `field`. */
function carried<T>(value: T | null, kind: string, field: string, place: EventPlace): T {
  if (value === null) {
    throw new TypeError(`a ${kind} event (transaction ${place.transaction}, event ${place.eventIndex}) without its ${field}`);
  }
  return value;
}

/** The rows of `events`, a block's ledger events in emission order, for the tables of this module (see the module comment). */
export function ledgerEventRows(events: readonly LedgerEvent[]): LedgerEventRows {
  const indexes = ledgerEventIndexes(events);
  const zswapInputs: ZswapInputRow[] = [];
  const zswapOutputs: ZswapOutputRow[] = [];
  const contractDeploys: ContractDeployRow[] = [];
  const otherEvents: OtherEventRow[] = [];
  events.forEach((event, i) => {
    const place: EventPlace = {
      transaction: event.transaction,
      eventIndex: indexes[i] as number,
      logicalSegment: event.logicalSegment,
      physicalSegment: event.physicalSegment,
    };
    switch (event.kind) {
      case "zswap-input":
        zswapInputs.push({ ...place, nullifier: carried(event.nullifier, event.kind, "nullifier", place), contractAddress: event.contractAddress });
        break;
      case "zswap-output":
        zswapOutputs.push({
          ...place,
          commitment: carried(event.commitment, event.kind, "commitment", place),
          treeIndex: carried(event.treeIndex, event.kind, "tree index", place),
          contractAddress: event.contractAddress,
          evidence: carried(event.evidence, event.kind, "evidence", place),
          ciphertext: event.ciphertext,
        });
        break;
      case "contract-deploy":
        contractDeploys.push({ ...place, contractAddress: carried(event.contractAddress, event.kind, "address", place) });
        break;
      case "param-change":
        otherEvents.push({ ...place, kind: event.kind });
        break;
      case "dust-initial-utxo":
      case "dust-generation-dtime-update":
      case "dust-spend-processed":
        break;
      default: {
        const unknown: never = event.kind;
        throw new Error(`a ledger event of a kind core-ledger-state does not know: ${String(unknown)}`);
      }
    }
  });
  return { zswapInputs, zswapOutputs, contractDeploys, otherEvents };
}

/**
 * Writes block `height`'s ledger events (see the module comment): one statement per table that has rows. A deploy
 * address `contract_deploys` already holds fails the block with `duplicate-contract-address` (with the height and the
 * address), raised from the unique index ({@link CONTRACT_DEPLOYS_ADDRESS_KEY}) as its cause; every other failure is
 * passed on unchanged.
 */
export async function writeLedgerEvents(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  events: readonly LedgerEvent[],
): Promise<void> {
  const rows = ledgerEventRows(events);
  if (rows.zswapInputs.length > 0) await insertZswapInputs(w, height, rows.zswapInputs);
  if (rows.zswapOutputs.length > 0) await insertZswapOutputs(w, height, rows.zswapOutputs);
  if (rows.contractDeploys.length > 0) {
    try {
      await insertContractDeploys(w, height, rows.contractDeploys);
    } catch (error) {
      const details = error instanceof UmbraError ? error.details : undefined;
      if (details?.sqlstate !== "23505" || details.constraint !== CONTRACT_DEPLOYS_ADDRESS_KEY) throw error;
      const addresses = rows.contractDeploys.map((row) => hex(row.contractAddress));
      throw new UmbraError(
        "duplicate-contract-address",
        `the block at height ${height} deploys a contract at an address ${CONTRACT_DEPLOYS_TABLE} already holds (its deploys: ` +
          `${addresses.join(", ")}): an address is the hash of a deploy's initial state and nonce, so a chain never ` +
          `deploys one twice; the unique index on ${CONTRACT_DEPLOYS_TABLE}.contract_address refused it, and processing ` +
          `halts at ${height}`,
        { height, addresses },
        { cause: error },
      );
    }
  }
  if (rows.otherEvents.length > 0) await insertOtherEvents(w, height, rows.otherEvents);
}
