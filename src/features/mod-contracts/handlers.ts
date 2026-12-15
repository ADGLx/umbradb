/**
 * What `mod-contracts`' routes answer (`./routes.ts`). Every answer gives the committed height and block hash it was
 * read at (`height`, `hash`), and reads nothing above that height.
 *
 * **`getState`** reads, at the asked height (the committed one without it):
 * 1. the asked block's hash and protocol version (`./sql.ts`), and those of the block the state was recorded at;
 * 2. where the contract's state is (`ContractStateReader.locate`): the last `core_contract_states` row at or below the
 *    height, with its ledger version. None is `contract-not-found`. A ledger 8 state is `ledger-8-state`, decided
 *    before any node is read: ledger 8's package cannot load a contract state;
 * 3. the ledger parameters in force after the asked block (`ledger-parameters`' process item);
 * 4. the state's nodes, joined into `ContractState.serialize` bytes in the reader's worker thread. A state whose nodes
 *    pass the module's `maxStateBytes` is `state-too-large`. A node that is not stored is a defect, answered as one.
 *
 * **`getDeploy`** reads the `contract_deploys` row of the address at or below the committed height, with its block
 * and its transaction. None is `contract-not-found`. It gives no state: `getState` at the deploy's height gives the
 * state after the deploy's block.
 */

import type { ContractStateRef } from "../../backbone/core-contract-states/read.js";
import type { LedgerParametersAt } from "../../backbone/core-ledger-parameters/core-ledger-parameters.js";
import type { ReadHandle } from "../../db/api.js";
import { type RouteContext, RouteError } from "../../modules/route.js";
import type { DeployRequest, DeployResponse, StateRequest, StateResponse } from "./schemas.js";
import { blockAt, deployOf } from "./sql.js";

/** Bytes as a route writes them: `0x` and lowercase hex. */
export const hex0x = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** The bytes of `0x` hex an input schema accepted. */
export const bytesOf = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex.slice(2), "hex"));

/** A block's time as an answer writes it: RFC 3339 in UTC, with milliseconds when it has any. */
export function blockTimeText(ms: bigint): string {
  const text = new Date(Number(ms)).toISOString();
  return text.endsWith(".000Z") ? `${text.slice(0, -5)}Z` : text;
}

/** Where a contract's state is and its bytes: what `ContractStateReader` does. */
export interface StateSource {
  locate(read: ReadHandle, address: Uint8Array, height: bigint): Promise<ContractStateRef | null>;
  load(read: ReadHandle, ref: ContractStateRef): Promise<Uint8Array>;
}

/** The ledger parameters at a height at or below `read`'s committed one; null where none are stored. */
export type ParametersAt = (height: bigint, read: ReadHandle) => Promise<LedgerParametersAt | null>;

/** `height-ahead`: a height above the committed one. */
export const heightAhead = (what = "the height"): RouteError => new RouteError("out-of-range", "height-ahead", `${what} is above the committed height`);

/** `contract-not-found`, with what was not found. */
const contractNotFound = (message: string): RouteError => new RouteError("not-found", "contract-not-found", message);

/** `height-not-stored`: a height whose block or parameters this database does not hold. */
const heightNotStored = (what: string): RouteError => new RouteError("not-found", "height-not-stored", `this database holds no ${what} at the height`);

/** The handler of `getState` (see the module comment). */
export async function selectState(states: StateSource, parametersAt: ParametersAt, input: StateRequest, context: RouteContext): Promise<StateResponse> {
  const { read } = context;
  const at = input.height ?? context.height;
  if (at > context.height) throw heightAhead();
  const block = await blockAt(read, at);
  if (block === undefined) throw heightNotStored("block");
  const ref = await states.locate(read, bytesOf(input.address), at);
  if (ref === null) throw contractNotFound("no block at or below the height touched the contract");
  if (ref.ledger === "v8") {
    throw new RouteError("unimplemented", "ledger-8-state", "the contract's state at the height was recorded under ledger 8, whose states this server does not load");
  }
  const parameters = await parametersAt(at, read);
  if (parameters === null) throw heightNotStored("ledger parameters");
  const recorded = ref.height === at ? block : await blockAt(read, ref.height);
  if (recorded === undefined) throw new Error(`the contract's state is recorded at height ${ref.height}, where no block is stored`);
  let bytes: Uint8Array;
  try {
    bytes = await states.load(read, ref);
  } catch (error) {
    // The reader's only RangeError past `locate` is a state over its bound.
    if (error instanceof RangeError) {
      throw new RouteError("resource-exhausted", "state-too-large", "the contract's state is larger than this server's maxStateBytes");
    }
    throw error;
  }
  return {
    height: context.height,
    hash: context.hash,
    block: { height: at, hash: hex0x(block.hash), protocolVersion: block.specVersion },
    state: { height: ref.height, hash: hex0x(recorded.hash), protocolVersion: recorded.specVersion, bytes: hex0x(bytes) },
    parameters: hex0x(parameters.parameters),
  };
}

/** The handler of `getDeploy` (see the module comment). */
export async function selectDeploy(input: DeployRequest, context: RouteContext): Promise<DeployResponse> {
  const deploy = await deployOf(context.read, bytesOf(input.address), context.height);
  if (deploy === undefined) throw contractNotFound("no applied deploy at or below the committed height created the contract");
  return {
    height: context.height,
    hash: context.hash,
    deploy: {
      height: deploy.height,
      blockHash: hex0x(deploy.blockHash),
      blockTime: blockTimeText(deploy.blockTimeMs),
      txIndex: deploy.txIndex,
      txHash: hex0x(deploy.txHash),
      outcome: deploy.outcome,
      segment: deploy.segment,
    },
  };
}
