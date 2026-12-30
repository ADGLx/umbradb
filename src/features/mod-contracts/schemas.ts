/**
 * The shapes of `mod-contracts`' routes and topics, as zod schemas. The core checks every input and writes every
 * output and every message with them, and the TypeScript types come from the same schemas.
 *
 * - **Bytes** are text on both sides, `0x` and lowercase hex: a contract address, a block hash and a transaction hash
 *   are 32 bytes ({@link bytes32}); a state and the parameters are of any length (`hexBytes()`). Midnight writes these
 *   values as hex and has no Bech32m form for them, so none is taken or given.
 * - **Heights** and a `Uint<128>` amount are a `bigint` to the handler and digits in a string to a client
 *   (`uintText`); a transaction's index, a log's index, a segment, a log version and a protocol version are JSON
 *   integers.
 */

import { z } from "zod";
import { hashHex, hexBytes } from "../../config/core-settings.js";
import { LOG_EVENT_TYPES } from "../../backbone/contract-logs/sql.js";
import { uintText } from "../../helpers/bigint-text.js";
import type { LogEventType } from "../../ledger/types.js";
import { DEFAULT_LIST_LIMIT } from "../../modules/route.js";
import { EVENT_LAYOUTS, type EventLayout, FIELDS_ERRORS } from "./decode.js";

/** 32 bytes: `0x` and 64 lowercase hex digits. */
export const bytes32 = () => hashHex().describe("32 bytes as 0x-prefixed lowercase hex");
/** A contract address: 32 bytes as hex. */
const address = () => bytes32().describe("the contract's address: 32 bytes as 0x-prefixed lowercase hex");
/** A block height; 63 bits, as the database stores it. */
export const height = () => uintText(63);
/** A protocol version: the spec version of the runtime in force at a height. */
export const protocolVersion = () => z.int().min(0).describe("the spec version of the runtime in force at the height");
const index = () => z.int().min(0);

/** `getState`'s input: the contract's address, the height to read at, the committed height without it, and the answer's form. */
export const StateRequest = z.strictObject({
  address: address(),
  height: height().optional().describe("the height to read the state at; the committed height when absent"),
  format: z.enum(["bytes", "json"]).optional().describe("the answer's form: the state's bytes when absent"),
});
export type StateRequest = z.output<typeof StateRequest>;

/** A block: its height, its hash and its protocol version. */
const Block = z.strictObject({ height: height(), hash: bytes32(), protocolVersion: protocolVersion() });

/**
 * `getState`'s answer with `format=json`: the asked block; the contract's state after the last block at or below it that touched the
 * contract, with that block's height, hash and protocol version; and the ledger parameters in force after the asked
 * block. The committed height read at is in the answer's headers, not here.
 */
export const StateResponse = z.strictObject({
  block: Block.describe("the asked block: the request's height, or the committed one"),
  state: z
    .strictObject({
      height: height().describe("the last block at or below the asked one that touched the contract"),
      hash: bytes32().describe("that block's hash"),
      protocolVersion: protocolVersion(),
      bytes: hexBytes().describe("the contract's state as ContractState.serialize gives it, for ContractState.deserialize"),
    })
    .describe("the contract's state after the block it was recorded at"),
  parameters: hexBytes().describe("the ledger parameters in force after the asked block, the ledger's tagged serialization, for LedgerParameters.deserialize"),
});
export type StateResponse = z.output<typeof StateResponse>;

/** `getDeploy`'s input: the contract's address. */
export const DeployRequest = z.strictObject({ address: address() });
export type DeployRequest = z.output<typeof DeployRequest>;

/** A transaction's outcome, as `core-block-parsed` stores it: every segment applied, some of them, or none. */
export const Outcome = z.enum(["success", "partial", "failure"]);

/** `getDeploy`'s answer: where the contract was deployed. The committed height read at is in the answer's headers. */
export const DeployResponse = z.strictObject({
  deploy: z.strictObject({
    height: height(),
    blockHash: bytes32(),
    blockTime: z.string().describe("the block's time, RFC 3339 in UTC, with milliseconds when it has any"),
    txIndex: index().describe("the deploying transaction's index in its block"),
    txHash: bytes32(),
    outcome: Outcome.describe("the deploying transaction's outcome"),
    segment: index().describe("the deploy's logical segment in its transaction"),
  }),
});
export type DeployResponse = z.output<typeof DeployResponse>;

/** A cursor's text, as a route gave it. */
const cursorText = () => z.string().regex(/^[A-Za-z0-9_-]{1,2048}$/, { error: "expected a cursor this route gave" });

/** The most addresses a subscription's filter of a topic of the module may give. */
export const MAX_FILTER_ADDRESSES = 256;

/**
 * A message of the topic `contracts.states`: a contract whose state the frame's block recorded, and the key of
 * that state. Equal keys are equal states, so a key equal to the previous message's is an unchanged state.
 */
export const StateMessage = z.strictObject({
  address: address(),
  stateKey: bytes32().describe("the key of the contract's state after the block: equal keys are equal states"),
});
export type StateMessage = z.output<typeof StateMessage>;

/** A page of states: `DEFAULT_STATES_LIMIT` unless the request's `limit` says, and never more than `MAX_STATES_LIMIT`. */
export const DEFAULT_STATES_LIMIT = DEFAULT_LIST_LIMIT;
export const MAX_STATES_LIMIT = 1_000;

/**
 * `getStates`' input: the contract's address, and either a first page's `since` or a later page's `cursor`; `limit` on
 * either.
 */
export const StatesRequest = z.strictObject({
  address: address(),
  since: height().optional().describe("the last height the client holds: the rows above it; required on a first page, never beside a cursor"),
  cursor: cursorText().optional().describe("the nextCursor of an earlier page of this pass, given with the same address"),
  limit: z.int().min(1).max(MAX_STATES_LIMIT).optional().describe(`rows a page, 1 to ${MAX_STATES_LIMIT}; ${DEFAULT_STATES_LIMIT} when absent`),
});
export type StatesRequest = z.output<typeof StatesRequest>;

/**
 * A `getStates` cursor, as JSON inside the opaque base64url text `nextCursor` gives: the address it pages (`a`), the
 * committed height of the pass's first page (`h`), and the height of the last row given (`k`).
 */
export const StatesCursor = z.strictObject({ a: bytes32(), h: height(), k: height() });
export type StatesCursor = z.output<typeof StatesCursor>;

/** One recorded state of a contract: the block's height and hash, and the state's key. */
export const StateRow = z.strictObject({
  height: height(),
  blockHash: bytes32(),
  stateKey: bytes32().describe("the key of the contract's state after the block, as the topic contracts.states gives it"),
});
export type StateRow = z.output<typeof StateRow>;

/**
 * `getStates`' answer: the committed height and block hash read at, a page of the contract's recorded states in height
 * order, and the cursor of the next page (null on the last).
 */
export const StatesResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  states: z.array(StateRow),
  nextCursor: z.string().nullable(),
});
export type StatesResponse = z.output<typeof StatesResponse>;

/** A page of events: `DEFAULT_EVENTS_LIMIT` unless the request's `limit` says, and never more than `MAX_EVENTS_LIMIT`. */
export const DEFAULT_EVENTS_LIMIT = DEFAULT_LIST_LIMIT;
export const MAX_EVENTS_LIMIT = 1_000;

/** An event type, as the ledger names it. */
export const EventType = z.enum(LOG_EVENT_TYPES as [LogEventType, ...LogEventType[]]);

const TYPE_LIST = /^[A-Za-z]{1,32}(,[A-Za-z]{1,32}){0,31}$/;

/** `types`: event type names separated by commas, each at most once, at least one; the handler takes them as a list. */
const eventTypes = () =>
  z
    .string()
    .regex(TYPE_LIST, { error: "expected event type names separated by commas" })
    .transform((text, context): LogEventType[] => {
      const names = text.split(",");
      for (const name of names) {
        if (!(LOG_EVENT_TYPES as readonly string[]).includes(name)) {
          context.addIssue({ code: "custom", message: `expected event types among ${LOG_EVENT_TYPES.join(", ")}` });
          return z.NEVER;
        }
      }
      if (new Set(names).size !== names.length) {
        context.addIssue({ code: "custom", message: "expected each event type at most once" });
        return z.NEVER;
      }
      return names as LogEventType[];
    })
    .describe(`event types separated by commas, each at most once: ${LOG_EVENT_TYPES.join(", ")}`);

/**
 * `getEvents`' input: the contract's address, and either a first page's selection (`types`, `fromHeight`, `toHeight`)
 * or a later page's `cursor`; `limit` on either.
 */
export const EventsRequest = z.strictObject({
  address: address(),
  types: eventTypes().optional(),
  fromHeight: height().optional().describe("the lowest height, inclusive; 0 when absent"),
  toHeight: height().optional().describe("the highest height, inclusive; the committed height when absent, and never above it"),
  cursor: cursorText().optional().describe("the nextCursor of an earlier page of this pass, given with the same address"),
  limit: z.int().min(1).max(MAX_EVENTS_LIMIT).optional().describe(`events a page, 1 to ${MAX_EVENTS_LIMIT}; ${DEFAULT_EVENTS_LIMIT} when absent`),
});
export type EventsRequest = z.output<typeof EventsRequest>;

/** A position in a contract's events: the height, the transaction's index, the log's index in the block. */
const Position = z.tuple([height(), index(), index()]);

/**
 * A `getEvents` cursor, as JSON inside the opaque base64url text `nextCursor` gives: the address it pages (`a`), the
 * types (`t`, null for all), the height bounds (`f`, `u`; `u` never above `h`), the committed height of the pass's first
 * page (`h`), and the position of the last event given (`k`).
 */
export const EventsCursor = z.strictObject({
  a: bytes32(),
  t: z.array(EventType).min(1).max(LOG_EVENT_TYPES.length).nullable(),
  f: height(),
  u: height(),
  h: height(),
  k: Position,
});
export type EventsCursor = z.output<typeof EventsCursor>;

/** The schema of a field of `kind` (`./decode.ts`). */
function fieldSchema(kind: EventLayout["fields"][number][1]): z.ZodType {
  if (kind === "uint128") return uintText(128);
  if (kind === "either") return z.strictObject({ kind: z.enum(["user", "contract"]), value: bytes32() });
  if ("maybe" in kind) return fieldSchema(kind.maybe).nullable();
  return z.string().regex(new RegExp(`^0x[0-9a-f]{${2 * kind.bytes}}$`)).describe(`${kind.bytes} bytes as 0x-prefixed lowercase hex`);
}

/** The fields of each event type, by name (`./decode.ts`); `Paused` and `Unpaused` have none. */
export const EventFields = z
  .union([
    ...Object.values(EVENT_LAYOUTS).map((layout) => z.strictObject(Object.fromEntries(layout.fields.map(([name, kind]) => [name, fieldSchema(kind)])))),
    z.strictObject({}),
  ] as unknown as [z.ZodType, z.ZodType, ...z.ZodType[]])
  .describe("the event's fields, as its type names them");

/** One event of a contract. */
export const Event = z.strictObject({
  height: height(),
  txIndex: index(),
  logIndex: index().describe("the log's number in its block, in emission order: (height, logIndex) orders a contract's events"),
  txHash: bytes32(),
  blockHash: bytes32(),
  protocolVersion: protocolVersion(),
  entryPoint: z.strictObject({ hex: hexBytes(), utf8: z.string().nullable() }).describe("the entry point of the call that logged it"),
  logicalSegment: index().describe("the logical segment: 0 for every contract log"),
  physicalSegment: index()
    .nullable()
    .describe("the physical segment: the segment of the intent whose call logged it; null for an event stored before the column"),
  version: z.int().min(0).max(4_294_967_295).describe("the MIP-0002 log version"),
  eventType: EventType,
  fields: EventFields.nullable(),
  fieldsError: z.enum(FIELDS_ERRORS).optional().describe("why fields is null; absent when it is not"),
  data: hexBytes()
    .nullable()
    .describe("the logged value's bytes: the one atom of its cell, trailing zero bytes dropped; null when it is not one cell of one atom"),
});
export type Event = z.output<typeof Event>;

/**
 * A message of the topic `contracts.events`: one event of a contract, the `getEvents` item at the same position with
 * `address`, the contract, added. `fields` is null with `fieldsError` for data that does not decode, as in `getEvents`.
 */
export const EventMessage = z.strictObject({ address: address(), ...Event.shape });
export type EventMessage = z.output<typeof EventMessage>;

/**
 * `getEvents`' answer: the committed height and block hash read at, a page of events, the cursor of the next page
 * (null on the last), and the number of unresolved log sites of the contract in the positions the page covers (0 but
 * under the development-only `core-contract-logs-fast`).
 */
export const EventsResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  events: z.array(Event),
  nextCursor: z.string().nullable(),
  unresolvedSites: z.int().min(0),
});
export type EventsResponse = z.output<typeof EventsResponse>;
