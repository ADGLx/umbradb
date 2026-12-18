/**
 * What `mod-unshielded`'s two routes answer (`./routes.ts`): pages of an address's outputs read from
 * `core_unshielded.outputs` (`./sql.ts`), each answer with the committed height and block hash it was read at.
 *
 * **One height for a pass.** The first page is read at the request's committed height, which its cursor carries; every
 * later page is read at that height, whatever committed since, so a pass shows no output created and no spend made
 * above it. That height is the `since` of the wallet's next `getChanges`.
 *
 * **An address** is the unshielded address text of the process's network (`../../helpers/bech32m.ts`); `prefix` is
 * that network's (`mn_addr`, `mn_addr_preprod`, …). The table's `owner` is its 32 bytes.
 *
 * **A cursor** is opaque text a route gave. It holds the address, and for `getChanges` the `since`, of the request it
 * pages: given with another, it is refused. It is a position and no permission: a request reads only its own
 * address's rows wherever a cursor points.
 */

import { decodeUnshieldedAddress } from "../../helpers/bech32m.js";
import { pageCursor } from "../../helpers/page-cursor.js";
import { invalidRequest, type RouteContext, RouteError } from "../../modules/route.js";
import { dustEraStart, dustRegistrations } from "./dust.js";
import { ChangesCursor, type ChangesRequest, DEFAULT_LIMIT, type Output, OutputsCursor, type OutputsRequest, type OutputsResponse } from "./schemas.js";
import { blockHashAt, type CreatedKey, type OutputRow, outputsCreated, outputsSpentSince, type SpentKey } from "./sql.js";

/** Bytes as a route writes them: `0x` and lowercase hex. */
export const hex0x = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** The 32 bytes of an address its request's schema accepted for the network of `prefix`. */
function ownerOf(prefix: string, address: string): Uint8Array {
  const owner = decodeUnshieldedAddress(prefix, address);
  if (owner === undefined) throw invalidRequest("address: expected an unshielded address of this network");
  return owner;
}

/** A block's time as an answer writes it: RFC 3339 in UTC, with milliseconds when it has any. */
export function blockTimeText(ms: bigint): string {
  const text = new Date(Number(ms)).toISOString();
  return text.endsWith(".000Z") ? `${text.slice(0, -5)}Z` : text;
}

/** A stored row as an answer gives it. */
export const outputJson = (row: OutputRow, registeredForDustGeneration: boolean | null): Output => ({
  intentHash: hex0x(row.intentHash),
  outputNo: row.outputNo,
  tokenType: hex0x(row.tokenType),
  value: row.value,
  height: row.height,
  txIndex: row.txIndex,
  blockTime: blockTimeText(row.blockTimeMs),
  spentHeight: row.spentHeight,
  spentTxIndex: row.spentTxIndex,
  registeredForDustGeneration,
});

/**
 * `rows`, read at `at`, as an answer gives them, each with its Dust registration in the era of `at` where `dust`
 * (`core-dust-generations` runs), else null.
 */
async function outputsJson(read: RouteContext["read"], dust: boolean, at: bigint, rows: readonly OutputRow[]): Promise<Output[]> {
  const registered = dust && rows.length > 0 ? await dustRegistrations(read, rows, await dustEraStart(read, at)) : undefined;
  return rows.map((row, i) => outputJson(row, registered?.[i] ?? null));
}

const outputsCursors = pageCursor(OutputsCursor);
const changesCursors = pageCursor(ChangesCursor);

export const encodeOutputsCursor = (cursor: OutputsCursor): string => outputsCursors.encode(cursor);
export const encodeChangesCursor = (cursor: ChangesCursor): string => changesCursors.encode(cursor);

const createdKey = (row: OutputRow): CreatedKey => [row.height, row.txIndex, row.seq];
const spentKey = (row: OutputRow): SpentKey => [row.spentHeight as bigint, row.spentTxIndex as number, row.height, row.txIndex, row.seq];

/**
 * The height a pass reads at and that block's hash: the request's own for a first page, the cursor's for a later one.
 * A cursor of a height this database has not committed is refused `out-of-range`.
 */
async function readAt(pass: bigint | undefined, { read, height, hash }: RouteContext): Promise<{ at: bigint; hash: string }> {
  if (pass === undefined || pass === height) return { at: height, hash };
  const stored = pass > height ? undefined : await blockHashAt(read, pass);
  if (stored === undefined) throw new RouteError("out-of-range", "height-not-committed", "cursor: its pass reads at a height that is not committed here");
  return { at: pass, hash: hex0x(stored) };
}

/** The handler of `getOutputs`: every output of the address, spent or not, in creation order, a page at a time. */
export async function selectOutputs(prefix: string, dust: boolean, input: OutputsRequest, context: RouteContext): Promise<OutputsResponse> {
  const limit = input.limit ?? DEFAULT_LIMIT;
  const cursor = input.cursor === undefined ? undefined : outputsCursors.decode(input.cursor);
  if (cursor !== undefined && cursor.a !== input.address) throw invalidRequest("cursor: not a cursor this route issued for this address");
  const { at, hash } = await readAt(cursor?.h, context);
  const rows = await outputsCreated(context.read, at, ownerOf(prefix, input.address), -1n, cursor?.k, limit + 1);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    height: at,
    hash,
    outputs: await outputsJson(context.read, dust, at, page),
    nextCursor: rows.length > limit && last !== undefined ? encodeOutputsCursor({ a: input.address, h: at, k: [...createdKey(last)] }) : null,
  };
}

/**
 * The handler of `getChanges`: the address's outputs created above `since` or spent above it, a page at a time: first
 * those created above `since`, in creation order, then those spent above it, by where they were spent. A `since`
 * above the committed height is refused `out-of-range`.
 *
 * **A row may come twice, by design.** An output created above `since` and spent above it is in both parts, the same
 * row both times (the first part already gives its spend). Each part then reads exactly the rows of its page from its
 * own index, with none to skip. A client keeps one row per `intentHash` and `outputNo`, so the second copy replaces
 * the first with the same values; a client that counts or lists an answer's rows drops the repeats first.
 */
export async function selectChanges(prefix: string, dust: boolean, input: ChangesRequest, context: RouteContext): Promise<OutputsResponse> {
  const limit = input.limit ?? DEFAULT_LIMIT;
  const cursor = input.cursor === undefined ? undefined : changesCursors.decode(input.cursor);
  if (cursor !== undefined && (cursor.a !== input.address || cursor.s !== input.since)) {
    throw invalidRequest("cursor: not a cursor this route issued for this address and since");
  }
  const { at, hash } = await readAt(cursor?.h, context);
  if (input.since > at) throw new RouteError("out-of-range", "since-above-height", "since: above the committed height");
  const owner = ownerOf(prefix, input.address);
  const bound = { a: input.address, s: input.since, h: at };

  const page: OutputRow[] = [];
  if (cursor === undefined || cursor.p === "created") {
    const created = await outputsCreated(context.read, at, owner, input.since, cursor?.p === "created" ? cursor.k : undefined, limit + 1);
    if (created.length > limit) {
      const rows = created.slice(0, limit);
      const last = rows.at(-1) as OutputRow;
      return { height: at, hash, outputs: await outputsJson(context.read, dust, at, rows), nextCursor: encodeChangesCursor({ ...bound, p: "created", k: [...createdKey(last)] }) };
    }
    page.push(...created);
  }
  const room = limit - page.length;
  const after = cursor?.p === "spent" && cursor.k !== null ? cursor.k : undefined;
  const spent = await outputsSpentSince(context.read, at, owner, input.since, after, room + 1);
  const taken = spent.slice(0, room);
  page.push(...taken);
  const lastSpent = taken.at(-1);
  return {
    height: at,
    hash,
    outputs: await outputsJson(context.read, dust, at, page),
    nextCursor: spent.length > room ? encodeChangesCursor({ ...bound, p: "spent", k: lastSpent === undefined ? null : [...spentKey(lastSpent)] }) : null,
  };
}
