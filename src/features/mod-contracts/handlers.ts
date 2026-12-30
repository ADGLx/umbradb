/**
 * What `mod-contracts`' routes answer (`./routes.ts`). Every answer is one read at the committed height and reads
 * nothing above it. The core gives that height and its block hash in the answer's `X-Umbra-Height` and `X-Umbra-Hash`
 * headers. `getStates` and `getEvents`, whose callers continue from that height, also give them in the body (`height`,
 * `hash`); `getState` and `getDeploy` do not repeat them. `getStateFields` is in `./state-fields.ts`.
 *
 * **`getState`** reads, at the asked height (the committed one without it):
 * 1. the asked block's hash and protocol version (`./sql.ts`), and those of the block the state was recorded at;
 * 2. where the contract's state is (`ContractStateReader.locate`): the last `core_contract_states` row at or below the
 *    height, with its ledger version. None is `contract-not-found`. A ledger 8 state is `ledger-8-state`, decided
 *    before any node is read: ledger 8's package cannot load a contract state;
 * 3. for `format=json` alone, the ledger parameters in force after the asked block (`ledger-parameters`' process item);
 * 4. once the request's read ended (`afterRead`), so that no request holds a database session while it waits: the
 *    state's `ContractState.serialize` bytes, from memory or rebuilt from their nodes (`./sent-states.ts`). A state
 *    whose nodes pass the module's `maxStateBytes` is `state-too-large`. A node that is not stored is a defect,
 *    answered as one.
 *
 * It answers the state's bytes, gzip-compressed for a client that takes it, with the two blocks in {@link stateHeaders}
 * and the state's key as the `ETag`; a client that holds the state is answered 304 after step 2, before its bytes are
 * read. `format=json` answers all of it as JSON.
 *
 * **`getDeploy`** reads the `contract_deploys` row of the address at or below the committed height, with its block
 * and its transaction. None is `contract-not-found`. It gives no state: `getState` at the deploy's height gives the
 * state after the deploy's block.
 *
 * **`getStates`** reads a contract's `core_contract_states.states` rows above a height a page at a time
 * ({@link selectStates}): the heights at which its state was recorded, with each block's hash and the state's key.
 *
 * **`getEvents`** reads a contract's `contract_logs.logs` rows a page at a time ({@link selectEvents}), each with its
 * stored data read into its type's fields and the logged value's bytes (`./decode.ts`).
 */

import type { ContractStateRef } from "../../backbone/core-contract-states/read.js";
import type { LedgerParametersAt } from "../../backbone/core-ledger-parameters/core-ledger-parameters.js";
import type { ReadHandle } from "../../db/api.js";
import { pageCursor } from "../../helpers/page-cursor.js";
import type { AlignedValue } from "../../ledger/aligned-value.js";
import type { StatePathResult } from "../../ledger/state-path.js";
import type { LogEventType } from "../../ledger/types.js";
import {
  type AfterRead,
  afterRead,
  type BinaryFile,
  type BinaryRouteContext,
  binaryData,
  invalidRequest,
  type JsonAnswer,
  type RouteContext,
  RouteError,
} from "../../modules/route.js";
import { decodeEvent } from "./decode.js";
import {
  DEFAULT_EVENTS_LIMIT,
  DEFAULT_STATES_LIMIT,
  type DeployRequest,
  type DeployResponse,
  type Event,
  EventsCursor,
  type EventsRequest,
  type EventsResponse,
  type StateRequest,
  type StateResponse,
  StatesCursor,
  type StatesRequest,
  type StatesResponse,
} from "./schemas.js";
import type { SentState } from "./sent-states.js";
import {
  beforeHeight,
  blockAt,
  deployOf,
  type EventPosition,
  type EventRow,
  eventsOf,
  type SitePosition,
  statesOf,
  throughHeight,
  unresolvedSitesBetween,
} from "./sql.js";

/** Bytes as a route writes them: `0x` and lowercase hex. */
export const hex0x = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** The bytes of `0x` hex an input schema accepted. */
export const bytesOf = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex.slice(2), "hex"));

/** A block's time as an answer writes it: RFC 3339 in UTC, with milliseconds when it has any. */
export function blockTimeText(ms: bigint): string {
  const text = new Date(Number(ms)).toISOString();
  return text.endsWith(".000Z") ? `${text.slice(0, -5)}Z` : text;
}

/** Where a contract's state is (`ContractStateReader`), its bytes (`SentStates`) and its single values (`readStateFields`). */
export interface StateSource {
  locate(read: ReadHandle, address: Uint8Array, height: bigint): Promise<ContractStateRef | null>;
  /**
   * The state's bytes, gzip-compressed only when `gzip`, asked for once the request's read ended; `signal` aborts when
   * nobody waits for them any more.
   */
  bytes(ref: ContractStateRef, gzip: boolean, signal: AbortSignal): Promise<SentState>;
  /** What each path leads to in the state, read through `read`; a `RangeError` past the module's `maxStateBytes`. */
  fields(read: ReadHandle, ref: ContractStateRef, paths: readonly (readonly AlignedValue[])[]): Promise<StatePathResult[]>;
}

/** The ledger parameters at a height at or below `read`'s committed one; null where none are stored. */
export type ParametersAt = (height: bigint, read: ReadHandle) => Promise<LedgerParametersAt | null>;

/** `height-ahead`: a height above the committed one. */
export const heightAhead = (what = "the height"): RouteError => new RouteError("out-of-range", "height-ahead", `${what} is above the committed height`);

/** `contract-not-found`, with what was not found. */
export const contractNotFound = (message: string): RouteError => new RouteError("not-found", "contract-not-found", message);

/** `height-not-stored`: a height whose block or parameters this database does not hold. */
export const heightNotStored = (what: string): RouteError => new RouteError("not-found", "height-not-stored", `this database holds no ${what} at the height`);

/** The media type of `getState`'s bytes. */
export const STATE_CONTENT_TYPE = "application/octet-stream";

/** A block as an answer names it. */
type StateBlock = StateResponse["block"];

/** The headers of `getState`'s bytes: the asked block, and the one the state was recorded at, as `format=json` writes them. */
const stateHeaders = (block: StateBlock, state: StateBlock): Record<string, string> => ({
  "X-Umbra-Block-Height": String(block.height),
  "X-Umbra-Block-Hash": block.hash,
  "X-Umbra-Block-Version": String(block.protocolVersion),
  "X-Umbra-State-Height": String(state.height),
  "X-Umbra-State-Hash": state.hash,
  "X-Umbra-State-Version": String(state.protocolVersion),
});

/** The state's bytes from `states`; `state-too-large` for one over the module's bound. */
async function sentState(states: StateSource, ref: ContractStateRef, gzip: boolean, signal: AbortSignal): Promise<SentState> {
  try {
    return await states.bytes(ref, gzip, signal);
  } catch (error) {
    // The reader's only RangeError past `locate` is a state over its bound.
    if (error instanceof RangeError) {
      throw new RouteError("resource-exhausted", "state-too-large", "the contract's state is larger than this server's maxStateBytes");
    }
    throw error;
  }
}

/** The handler of `getState` (see the module comment). */
export async function selectState(
  states: StateSource,
  parametersAt: ParametersAt,
  input: StateRequest,
  context: BinaryRouteContext,
): Promise<AfterRead<BinaryFile | JsonAnswer<StateResponse>>> {
  const { read, gzip } = context;
  const at = input.height ?? context.height;
  if (at > context.height) throw heightAhead();
  const asked = await blockAt(read, at);
  if (asked === undefined) throw heightNotStored("block");
  const ref = await states.locate(read, bytesOf(input.address), at);
  if (ref === null) throw contractNotFound("no block at or below the height touched the contract");
  if (ref.ledger === "v8") {
    throw new RouteError("unimplemented", "ledger-8-state", "the contract's state at the height was recorded under ledger 8, whose states this server does not load");
  }
  const json = input.format === "json";
  const parameters = json ? await parametersAt(at, read) : undefined;
  if (parameters === null) throw heightNotStored("ledger parameters");
  const recorded = ref.height === at ? asked : await blockAt(read, ref.height);
  if (recorded === undefined) throw new Error(`the contract's state is recorded at height ${ref.height}, where no block is stored`);
  const block: StateBlock = { height: at, hash: hex0x(asked.hash), protocolVersion: asked.specVersion };
  const state: StateBlock = { height: ref.height, hash: hex0x(recorded.hash), protocolVersion: recorded.specVersion };
  if (parameters !== undefined) {
    return afterRead(async (signal) => {
      const { bytes } = await sentState(states, ref, false, signal);
      return { json: { block, state: { ...state, bytes: hex0x(bytes) }, parameters: hex0x(parameters.parameters) } };
    });
  }
  const known = { etag: hex0x(ref.key), headers: stateHeaders(block, state) };
  return afterRead(async (signal) => {
    const sent = await sentState(states, ref, gzip, signal);
    return { ...binaryData(sent.bytes, STATE_CONTENT_TYPE), ...known, ...(sent.gzip ? { encoding: "gzip" as const } : {}) };
  }, known);
}

/** The handler of `getDeploy` (see the module comment). */
export async function selectDeploy(input: DeployRequest, context: RouteContext): Promise<DeployResponse> {
  const deploy = await deployOf(context.read, bytesOf(input.address), context.height);
  if (deploy === undefined) throw contractNotFound("no applied deploy at or below the committed height created the contract");
  return {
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

/** `cursor-mismatch`: a cursor given with another address, or beside a selection it carries. */
const cursorMismatch = (message: string): RouteError => new RouteError("invalid-argument", "cursor-mismatch", message);

/** `invalid-cursor`: text that is not a cursor this route gave. */
const invalidCursor = (): RouteError => new RouteError("invalid-argument", "invalid-cursor", "cursor: not a cursor of this route");

const statesCursors = pageCursor(StatesCursor);

/** What a page of `getStates` reads: the rows above `after` and at or below `at`, the pass's committed height. */
interface StatesPass {
  readonly after: bigint;
  readonly at: bigint;
}

/** The pass of a first page, from its `since`, or the one a later page's cursor carries (see {@link selectStates}). */
function statesPassOf(input: StatesRequest, committed: bigint): StatesPass {
  if (input.cursor === undefined) {
    if (input.since === undefined) throw invalidRequest("since: required on a first page, which gives no cursor");
    if (input.since > committed) throw heightAhead("since");
    return { after: input.since, at: committed };
  }
  if (input.since !== undefined) throw cursorMismatch("cursor: since travels in the cursor and is not given beside it");
  let cursor: StatesCursor;
  try {
    cursor = statesCursors.decode(input.cursor);
  } catch {
    throw invalidCursor();
  }
  if (cursor.a !== input.address) throw cursorMismatch("cursor: not a cursor this route gave for this address");
  if (cursor.h > committed) throw heightAhead("the cursor's pass");
  return { after: cursor.k, at: cursor.h };
}

/**
 * The handler of `getStates`: the contract's recorded states with a height above `since` and at or below the pass's
 * committed height, in height order, a page at a time; each the block's height and hash and the state's key, as the
 * topic `contracts.states` gives the key at that height.
 *
 * - **A first page** takes `since`, which it requires: a client that reconnects reads the rows above the last height it
 *   holds. A `since` above the committed height is `height-ahead`; one at it gives an empty page.
 * - **A later page** gives the same `address` and the `cursor`, which carries the committed height of the pass's first
 *   page and the last height given: every page of a pass shows no row above that height, while `height` and `hash`
 *   are each request's own read. `since` beside a cursor, or another address, is `cursor-mismatch`; text that is not a
 *   cursor of this route is `invalid-cursor`; a cursor whose pass is above this database's committed height (another
 *   server's) is `height-ahead`.
 */
export async function selectStates(input: StatesRequest, context: RouteContext): Promise<StatesResponse> {
  const limit = input.limit ?? DEFAULT_STATES_LIMIT;
  const pass = statesPassOf(input, context.height);
  const rows = await statesOf(context.read, bytesOf(input.address), pass.after, pass.at, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    height: context.height,
    hash: context.hash,
    states: page.map((row) => ({ height: row.height, blockHash: hex0x(row.blockHash), stateKey: hex0x(row.stateKey) })),
    nextCursor: rows.length > limit && last !== undefined ? statesCursors.encode({ a: input.address, h: pass.at, k: last.height }) : null,
  };
}

const eventsCursors = pageCursor(EventsCursor);

/** An entry point's bytes as an answer gives them: hex, and the text when they are UTF-8. */
function entryPointJson(bytes: Uint8Array): { hex: string; utf8: string | null } {
  let utf8: string | null;
  try {
    utf8 = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    utf8 = null;
  }
  return { hex: hex0x(bytes), utf8 };
}

/** A stored log as an answer gives it: its fields and the logged value's bytes, read from its stored data (`./decode.ts`). */
export function eventJson(row: EventRow): Event {
  const decoded = decodeEvent(row.eventType as LogEventType, row.version, row.data);
  return {
    height: row.height,
    txIndex: row.txIndex,
    logIndex: row.logIndex,
    txHash: hex0x(row.txHash),
    blockHash: hex0x(row.blockHash),
    protocolVersion: row.specVersion,
    entryPoint: entryPointJson(row.entryPoint),
    logicalSegment: row.logicalSegment,
    physicalSegment: row.physicalSegment,
    version: row.version,
    eventType: row.eventType as LogEventType,
    fields: decoded.fields,
    ...(decoded.fields === null ? { fieldsError: decoded.fieldsError } : {}),
    data: decoded.data === null ? null : hex0x(decoded.data),
  };
}

/** What a page selects: the types, the heights and the pass's committed height, and the position to read after. */
interface EventsPass {
  readonly types: LogEventType[] | null;
  readonly from: bigint;
  readonly to: bigint;
  readonly at: bigint;
  readonly after: EventPosition | undefined;
}

/** The selection of a first page, or the one a later page's cursor carries (see {@link selectEvents}). */
function passOf(input: EventsRequest, committed: bigint): EventsPass {
  if (input.cursor === undefined) {
    const from = input.fromHeight ?? 0n;
    if (input.toHeight !== undefined && from > input.toHeight) throw new RouteError("invalid-argument", "empty-range", "fromHeight is above toHeight");
    const to = input.toHeight === undefined || input.toHeight > committed ? committed : input.toHeight;
    return { types: input.types ?? null, from, to, at: committed, after: undefined };
  }
  if (input.types !== undefined || input.fromHeight !== undefined || input.toHeight !== undefined) {
    throw cursorMismatch("cursor: types, fromHeight and toHeight travel in the cursor and are not given beside it");
  }
  let cursor: EventsCursor;
  try {
    cursor = eventsCursors.decode(input.cursor);
  } catch {
    throw invalidCursor();
  }
  if (cursor.a !== input.address) throw cursorMismatch("cursor: not a cursor this route gave for this address");
  if (cursor.h > committed) throw heightAhead("the cursor's pass");
  return { types: cursor.t, from: cursor.f, to: cursor.u, at: cursor.h, after: cursor.k };
}

/**
 * The handler of `getEvents`: a contract's events with a height from `fromHeight` to `toHeight` and a type of `types`,
 * in `(height, txIndex, logIndex)` order, a page at a time.
 *
 * - **A first page** takes `types` (every type without it), `fromHeight` (0 without it) and `toHeight` (the committed
 *   height without it; one above it is taken as the committed height). `fromHeight` above `toHeight` as given is
 *   `empty-range`; a `fromHeight` above the committed height gives an empty page.
 * - **A later page** gives the same `address` and the `cursor`, which carries the selection and the committed height
 *   of the pass's first page: every page of a pass shows no event above that height, while `height` and `hash` are
 *   each request's own read. A selection beside a cursor, or another address, is `cursor-mismatch`; text that is not a
 *   cursor of this route is `invalid-cursor`; a cursor whose pass is above this database's committed height (another
 *   server's) is `height-ahead`.
 * - **Unresolved sites**: the count of the contract's `contract_logs.unresolved` sites after the previous page's last
 *   position (from `fromHeight` on a first page) through this page's last event (through the pass's highest height on
 *   the last page), whatever the types: a pass counts each site once. Logs and sites share one numbering of a block's
 *   log sites, so `(height, logIndex)` orders both.
 */
export async function selectEvents(input: EventsRequest, context: RouteContext): Promise<EventsResponse> {
  const limit = input.limit ?? DEFAULT_EVENTS_LIMIT;
  const pass = passOf(input, context.height);
  const address = bytesOf(input.address);
  const rows = pass.from > pass.to ? [] : await eventsOf(context.read, address, pass.after, pass.from, pass.to, pass.types, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const more = rows.length > limit && last !== undefined;
  const after: SitePosition = pass.after === undefined ? beforeHeight(pass.from) : [pass.after[0], pass.after[2]];
  const through: SitePosition = more ? [last.height, last.logIndex] : throughHeight(pass.to);
  const unresolvedSites = pass.from > pass.to ? 0 : await unresolvedSitesBetween(context.read, address, after, through);
  return {
    height: context.height,
    hash: context.hash,
    events: page.map(eventJson),
    nextCursor: more
      ? eventsCursors.encode({ a: input.address, t: pass.types, f: pass.from, u: pass.to, h: pass.at, k: [last.height, last.txIndex, last.logIndex] })
      : null,
    unresolvedSites,
  };
}
