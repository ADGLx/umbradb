import {
  assembleCall,
  type BuiltRequest,
  type CallChoice,
  countsParameter,
  type Manifest,
  type MaskPart,
  masksToDownload,
  parseManifest,
  type PlannedAnswer,
  type PlannedCall,
  planCalls,
  placeKey,
  type RequestScheme,
  splitAnswers,
} from "../../../src/private-sync/tables/index.js";
import type { ProcessDatabase } from "../../runner/process-backends.js";
import type { ChainRun } from "../mod-shielded-commitments/chain-harness.js";
import { scan } from "../mod-shielded-commitments/scan.js";

/**
 * A test wallet's sync of its shielded outputs through `mod-shielded`'s routes at one height, as
 * `docs/private-sync/shielded/read-record.md` gives it: the manifest of the height, `file/commitments` up to its
 * `entries`, the scan's matches (every candidate), the masks of every block of `commitments` served, in every table,
 * and the calls that read the matches' rows, full or short. What a wallet decodes from the answers depends on the
 * engine, so the caller cuts the records.
 */

/** What a wallet reads at a height before its calls. */
export interface HeightRead {
  readonly manifest: Manifest;
  /** `file/commitments` up to the height's `entries`. */
  readonly file: Uint8Array;
  /** The masks of every block served, in every table, in `masksToDownload`'s order, and their parts. */
  readonly masks: readonly { readonly part: MaskPart; readonly bytes: Uint8Array }[];
  /** The positions whose entry matched the wallet's key. */
  readonly matches: readonly number[];
}

/** One call sent: its plan, the requests built, and the answer of each planned request. */
export interface SentCall<R extends BuiltRequest> {
  readonly plan: PlannedCall;
  readonly requests: readonly R[];
  readonly answers: readonly PlannedAnswer[];
  readonly bodyBytes: number;
}

/** The manifest of `height`, the file to its entries, the scan with `secret`, and the masks. */
export async function readHeight(run: ChainRun, height: number, secret: Uint8Array): Promise<HeightRead> {
  const got = await run.get(`/mod-shielded/${height}/manifest`);
  if (got.status !== 200) throw new Error(`the manifest of ${height}: ${got.status}`);
  const manifest = parseManifest("mod-shielded", Buffer.from(got.bytes).toString("utf8"));
  const entries = manifest.names.commitments!.entries!;
  let file: Uint8Array = new Uint8Array(0);
  if (entries > 0) {
    const range = await run.get("/mod-shielded/file/commitments", { headers: { Range: `bytes=0-${36 * entries - 1}` } });
    if (range.status !== 206 && range.status !== 200) throw new Error(`file/commitments to ${entries} entries: ${range.status}`);
    file = range.bytes.subarray(0, 36 * entries);
  }
  const masks: { part: MaskPart; bytes: Uint8Array }[] = [];
  for (const part of masksToDownload(manifest, ["commitments"])) {
    const response = await run.get(`/mod-shielded/${part.route}?genesis=${manifest.genesis}`);
    if (response.status !== 200) throw new Error(`the masks ${part.route}: ${response.status}`);
    masks.push({ part, bytes: response.bytes });
  }
  return { manifest, file, masks, matches: scan(file, secret) };
}

/** The calls that read `positions` at the manifest's height, sent to its query route; each answer split by request. */
export async function sendCalls<R extends BuiltRequest>(
  run: ChainRun,
  manifest: Manifest,
  positions: readonly number[],
  call: CallChoice,
  scheme: RequestScheme<R>,
): Promise<SentCall<R>[]> {
  const reads = positions.map((p) => {
    const place = placeKey(manifest, "commitments", p);
    return { table: place.table, row: place.row };
  });
  const sent: SentCall<R>[] = [];
  for (const plan of planCalls(manifest, "commitments", reads, call)) {
    const assembled = await assembleCall<R>(plan, scheme);
    const counts = countsParameter(plan.layout);
    const response = await run.get(`/mod-shielded/${manifest.height}/query/commitments?genesis=${manifest.genesis}${counts === undefined ? "" : `&counts=${counts}`}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: assembled.body as Uint8Array<ArrayBuffer>,
    });
    if (response.status !== 200) throw new Error(`a ${call} call at ${manifest.height}: ${response.status} ${Buffer.from(response.bytes).toString("utf8").slice(0, 300)}`);
    sent.push({ plan, requests: assembled.requests, answers: splitAnswers(plan, response.bytes), bodyBytes: assembled.body.length });
  }
  return sent;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** A stored output, as the wallets' expectations read it. */
export interface FixtureOutput {
  readonly height: number;
  readonly position: number;
  readonly commitment: string;
  readonly ciphertext: Uint8Array | null;
}

/** The stored outputs, in tree order. */
export async function fixtureOutputs(db: ProcessDatabase): Promise<FixtureOutput[]> {
  const rows = await db.query(
    `SELECT height::int AS height, tree_index::int AS position, commitment, ciphertext FROM core_ledger_state.zswap_outputs
     ORDER BY tree_index`,
  );
  return rows.map((row) => ({
    height: Number(row.height),
    position: Number(row.position),
    commitment: hex(row.commitment as Uint8Array),
    ciphertext: row.ciphertext === null ? null : Uint8Array.from(row.ciphertext as Uint8Array),
  }));
}
