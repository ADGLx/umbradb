/**
 * Writes the client documents of the calls (full and short), the masks route and the refusals, `docs/private-sync/common/`
 * `calls.md`, `masks.md` and `refusals.md`, from the table layer's code (`src/private-sync/tables/`) and the vectors
 * (`test/private-sync/vectors/calls/`, `test/private-sync/vectors/manifest/`): every number from the functions run on
 * the vector manifests or read from a vector. `test/private-sync/tables/calls-documents.test.ts` fails when a
 * committed document differs from what this writes.
 *
 *     node --import tsx scripts/private-sync/calls-documents.ts           # writes the documents
 *     node --import tsx scripts/private-sync/calls-documents.ts --check   # exits 1 when one is stale
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  answerBytes,
  blockMasksBytes,
  blocksHolding,
  blocksToDownload,
  callLayout,
  callLimits,
  DEFAULT_RETRY_AFTER,
  IPIR_SP_1,
  type Manifest,
  MAX_CALL_TABLES,
  masksToDownload,
  nullifierReadMasks,
  parseManifest,
  queryNames,
  ROUTE_REFUSALS,
  requestBytes,
  requestsPerTable,
  type SyncModule,
  syncNames,
} from "../../src/private-sync/tables/index.js";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
/** The documents this script writes, relative to the repository. */
export const CALLS_DOCUMENTS = Object.freeze({
  calls: "docs/private-sync/common/calls.md",
  masks: "docs/private-sync/common/masks.md",
  refusals: "docs/private-sync/common/refusals.md",
});
const VECTORS = "test/private-sync/vectors/calls/";
const MANIFEST_VECTORS = "test/private-sync/vectors/manifest/";
const SETUP_IDENTIFIERS = "test/private-sync/vectors/setup-identifier/identifiers.json";

const read = (path: string): string => readFileSync(REPOSITORY + path, "utf8");
const vector = (file: string): any => JSON.parse(read(VECTORS + file));
const manifest = (module: SyncModule, file: string): Manifest => parseManifest(module, read(MANIFEST_VECTORS + file));

/** 38053 → "38,053". */
const n = (x: number): string => String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const code = (s: string): string => `\`${s}\``;

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

const MANIFESTS: readonly (readonly [string, SyncModule, string])[] = [
  ["Shielded, Mainnet", "mod-shielded", "shielded-mainnet.json"],
  ["Dust, Mainnet", "mod-dust", "dust-mainnet.json"],
  ["Shielded, 50 million outputs", "mod-shielded", "shielded-50-million.json"],
];

const p = IPIR_SP_1;
const limits = callLimits(p);
const masksBytes = blockMasksBytes(p);
const vectorLink = (file: string): string => `[${file}](../../../${VECTORS}${file})`;

/** The exchange vectors, each with what it shows. */
function exchanges(files: readonly string[]): string {
  return table(
    ["Exchange", "Shows"],
    files.map((file) => [vectorLink(file), read(VECTORS + file).split("\n")[0]!.replace(/^# /, "")]),
  );
}

/** n! as a float, exact up to 18! and close enough beyond for the chances below. */
const factorial = (k: number): number => (k <= 1 ? 1 : k * factorial(k - 1));

/**
 * The chance that `rows` rows, each in one of `tables` tables at random (a record's table is its key mod N, and a
 * wallet's keys fall evenly), put more than `perTable` in one table: the chance a wallet sends a second full call to the
 * name. The ways to place n rows with at most R in each of N tables are n! [x^n] (Σ_{j ≤ R} x^j / j!)^N, of N^n.
 */
export function secondCallChance(rows: number, tables: number, perTable: number): number {
  const term = Array.from({ length: perTable + 1 }, (_, j) => 1 / factorial(j));
  let poly = [1];
  for (let t = 0; t < tables; t++) {
    const next = new Array<number>(Math.min(rows, poly.length - 1 + perTable) + 1).fill(0);
    poly.forEach((a, i) => term.forEach((b, j) => i + j <= rows && (next[i + j]! += a * b)));
    poly = next;
  }
  const within = ((poly[rows] ?? 0) * factorial(rows)) / tables ** rows;
  const chance = 1 - within;
  return chance < 1e-12 ? 0 : chance;
}

/** A chance as the document prints it. */
const percent = (chance: number): string => (chance === 0 ? "0" : chance < 0.001 ? "under 0.1 %" : chance > 0.999 ? "over 99.9 %" : `${(100 * chance).toFixed(1)} %`);

function callsDocument(): string {
  const layouts: any[] = vector("layouts.json").layouts;
  const plans: any[] = vector("plans.json").cases;
  const shielded = manifest("mod-shielded", "shielded-mainnet.json");
  const dust = manifest("mod-dust", "dust-mainnet.json");
  const lengthRows = layouts.flatMap((entry: any, i: number) =>
    entry.names.map((l: any) => [
      MANIFESTS[i]![0],
      code(l.name),
      `${l.tables}`,
      `${l.requestsPerTable}`,
      `${n(l.rows)} × ${n(l.cols)}`,
      n(l.requestBytes),
      n(l.answerBytes),
      n(l.bodyBytes),
      n(l.answerBodyBytes),
    ]),
  );
  const perN = Array.from({ length: MAX_CALL_TABLES }, (_, i) => i + 1).map((tables) => {
    const r = requestsPerTable(p, tables);
    return [`${tables}`, `${r}`, `${tables * r}`];
  });
  const twoCalls = plans.find((c: any) => c.call === "full" && c.calls.length === 2)!;
  const twoShort = plans.find((c: any) => c.call === "short" && c.name === twoCalls.name && c.manifest === twoCalls.manifest && c.reads.length === twoCalls.reads.length)!;
  const twoLayout = callLayout(manifest(twoCalls.module, twoCalls.manifest), twoCalls.name);
  const shortSizes = twoShort.calls.map((call: any) => call.rows.flat().length);
  const mainnetCommitments = layouts[0].names.find((l: any) => l.name === "commitments");
  const fiftyCommitments = layouts[2].names.find((l: any) => l.name === "commitments");
  const short = (l: any, i: number) => `\`counts=${l.shortCalls[i].counts}\` is ${n(l.shortCalls[i].bodyBytes)} bytes and ${n(l.shortCalls[i].answerBodyBytes)} back`;
  const newBlock = answerBytes(p, 2 * p.ring) - answerBytes(p, p.ring);
  const chanceTables = [1, 2, 3, 5, 8];
  const chanceRows = [8, 16, 20, 24, 32].map((rows) => [
    `${rows}`,
    ...chanceTables.map((tables) => percent(secondCallChance(rows, tables, requestsPerTable(p, tables)))),
  ]);
  return `${[
    "# Calls",
    "",
    "How a wallet reads a record by PIR: a call to a name's tables, `POST …/<height>/query/<name>`, and its answer. A call is full or short, the wallet's choice at each call: the server takes either. Recommended, the faster for the case: a full call when a wallet reads many records (a sync), a short call when it needs one record (an update). A full call is padded with dummies to the size of every other full call of the name at the height; a short call holds only the requests the wallet needs, as few as one. What the requests and answers hold inside is the IPIR+SP scheme's, in its own documents; this document is their framing: how many requests, to which tables, in which order, each of which length, and what each kind of call shows the server.",
    "",
    "This document is written by `scripts/private-sync/calls-documents.ts` from the code (`src/private-sync/tables/call.ts`, `routes.ts`) and the vectors; a test fails when it differs. Sizes are in bytes. A range [a, b) holds a but not b. The manifest's fields and rules are in [manifest.md](manifest.md); the masks in [masks.md](masks.md); what a route refuses in [refusals.md](refusals.md); what every query route shares in [binary-routes.md](binary-routes.md).",
    "",
    "## The route",
    "",
    "- `POST /<area>/<height>/query/<name>`: the area (`shielded` or `dust`), a height of the window (`oldestHeight` to `height` of the latest manifest), and a name with a table in that height's manifest: " +
      `${queryNames(shielded).map(code).join(", ")} for \`mod-shielded\`; ${queryNames(dust).map(code).join(", ")} for \`mod-dust\`.`,
    "- The body is the call's bytes, sent with `Content-Type: application/octet-stream` and its `Content-Length`.",
    "- A query parameter `genesis`, required: the 64 lower-case hex digits of the genesis the wallet's files are of, the manifest's `genesis` (`…/query/commitments?genesis=<64 hex digits>`). A server of another chain answers `410 chain-changed`; a request without it is `400 invalid-request` (see [refusals.md](refusals.md)).",
    "- A query parameter `counts`, a short call's only: its requests to each table of the name, in table order, whole numbers between commas (`…&counts=2,0,1`). The full call sends none.",
    "- The answer is `200`, `Content-Type: application/octet-stream`, with its `Content-Length` and no `ETag`.",
    "",
    "## The body and the answer",
    "",
    "Everything follows from the manifest of the height the route names and, for a short call, its counts. For the name, N is `<name>.tables` and R = ⌈`callRequests` / N⌉ (`callRequests` is 32 under `ipir-sp-1`).",
    "",
    "- **The full call** is R requests to each table, N × R in all, the wallet's and dummies (below).",
    "- **A short call** is `counts[k]` requests to table k, each count from 0 to R and one at least in all, so it is never longer than the full call. Counts of R to every table are the full call itself, which a client sends without `counts`.",
    `- **The body** is the requests and nothing else, table by table: table 0's, then table 1's, up to table N − 1's. Each request is \`requestBytes(rows)\` = 36 + 27,648 + ⌈49 × \`rows\` / 8⌉ bytes (${n(requestBytes(p, 2048))} at 2,048 rows): the scheme's 4-byte magic and the 32-byte setup identifier of its table, its key, and one 49-bit coefficient a row. There is no header: the route names the height, the name and a short call's counts, and that height's manifest fixes N, R and the request's length.`,
    `- **The answer** is one answer for each request, in the order of the requests: answer i of table k answers request i of table k. Each is \`answerBytes(cols)\` = 36 + 32 + ⌈22 × \`cols\` / 8⌉ bytes (${n(answerBytes(p, 2048))} at 2,048 columns): the magic and the setup identifier, the SHA-256 of its request, and one 22-bit coefficient a column. \`cols\` is the columns served at the height the route names, so the answer's length follows that height.`,
    "- Request i of table k is bytes [(b + i) × request, (b + i + 1) × request) of the body, b being the requests to tables 0 to k − 1 (k × R in the full call); its answer the same with the answer's length (`requestRange`, `answerRange`).",
    "",
    "R and the requests of the full call for each N:",
    "",
    table(["N", "R", "Requests"], perN),
    "",
    `A sync module splits a name into at most ${MAX_CALL_TABLES} tables, which the route's limit is declared for (below): it publishes no manifest with more (\`servedState\` refuses one, and the route answers \`500\` if it meets one). The manifest's parser takes up to ${p.callRequests} tables, one for each request of a call, so a client meets more than ${MAX_CALL_TABLES} only from a server whose route is declared for more.`,
    "",
    "## Lengths at the vector manifests",
    "",
    `The full calls, from ${vectorLink("layouts.json")}, which also gives the byte range of every request and answer:`,
    "",
    table(["Manifest", "Name", "N", "R", "Shape", "Request", "Answer", "Call", "Answers"], lengthRows),
    "",
    `A short call of k requests is k requests and k answers of those lengths. At Mainnet's \`commitments\` (N = 1) ${short(mainnetCommitments, 0)}, against ${n(mainnetCommitments.bodyBytes)} and ${n(mainnetCommitments.answerBodyBytes)} for the full call. At 50 million outputs, \`commitments\` in 3 tables, ${short(fiftyCommitments, 0)} and ${short(fiftyCommitments, 1)}, against ${n(fiftyCommitments.bodyBytes)} and ${n(fiftyCommitments.answerBodyBytes)}. ${vectorLink("layouts.json")} gives two short calls of every name.`,
    "",
    "## Full or short: what the server learns",
    "",
    "- **Neither shows which rows.** A request names no key, position or row in the clear, and a dummy is built as a request for a row is.",
    "- **A full call** is the same size as every other full call of the name at the height, whatever the wallet reads. What the server sees is the number of calls a wallet sends to a name: one, or more when one table holds more than R of the wallet's rows. At N = 1 a second call means more than 32 rows read. At N above 1 it also depends on how the wallet's rows fall into the tables (a record's table is its key mod N), so a wallet of fewer rows sends a second call too, as below. The count of calls is not fixed: a wallet sends as many as its reads need.",
    "- **A short call** shows how many requests go to each table: how many records the wallet reads at that moment and, at N above 1, how many in each table, which is each record's key mod N (its table, not its row). It shows nothing of which row, and the server cannot tell a new record from an update or from a row that holds nothing of the wallet's. It is smaller and answered sooner, so it is the one recommended for one record.",
    "- **A second call** to a name at one height shows that the wallet reads more rows of one table than a call holds; a wallet that leaves what does not fit to its next sync's call shows nothing more than the one call.",
    "- **With nothing to read** a wallet that uses full calls still sends one to each name it queries; one that uses short calls sends none, which the server sees.",
    "",
    "The chance that a wallet sends a second full call to a name, for rows read spread over N tables at random (`secondCallChance` in the script that writes this document):",
    "",
    table(["Rows read", ...chanceTables.map((tables) => `N = ${tables} (R = ${requestsPerTable(p, tables)})`)], chanceRows),
    "",
    "## How many calls, and the dummies",
    "",
    "A wallet lists the rows it reads: for each record, its table and row (`placeKey`; a nullifier's key is its entry's position in `file/nullifiers`). Then (`planCalls(manifest, name, reads, \"full\" | \"short\")`):",
    "",
    "- each table and row is read once, however many of the wallet's records lie in that row;",
    `- a call holds at most R rows of a table, so a table with more than R of the wallet's rows needs more calls, full or short: as many as the largest ⌈rows of table k / R⌉. In ${vectorLink("plans.json")}, ${n(twoCalls.reads.length)} rows of one table of \`${twoCalls.name}\` (R = ${twoLayout.requestsPerTable}) give 2 full calls, or 2 short calls of ${shortSizes.map(n).join(" and ")} requests;`,
    "- in a full call each table's share of R requests holds the wallet's rows first, then dummies. A dummy asks a row drawn uniformly from [0, `rows`) by a cryptographic source, and is built by the same function as a request for a row, with a fresh secret of its own, so the two differ in nothing the server sees;",
    "- a short call holds the wallet's rows alone, table by table, and its route carries `counts` (`countsParameter`);",
    `- **a wallet with nothing to read** sends one full call to each name it queries, or no short call. At a sync a wallet queries ${syncNames(shielded).map(code).join(" and ")} (shielded) and ${syncNames(dust).map(code).join(", ")} (Dust). The shielded \`paths\` table is needed only to spend: a wallet reads it at a time of its own and keeps its masks current at each sync (see [../shielded/path.md](../shielded/path.md)). The nullifier table is read only to show where a coin was spent, recommended on demand after a sync (see [masks.md](masks.md)).`,
    "",
    "The wallet keeps the answers of its own rows (`splitAnswers`) and decodes each with its request's secret.",
    "",
    "## A call is built for the height its route names",
    "",
    "- **A split.** When a name gains a table at height h, a full call at h − 1 still sends 32 requests to the one table and one at h 16 to each of two. Each height's full call sent at the other is refused `400 bad-call` when its length differs, which it does whenever the rows changed with the split. A split that kept the rows gives two full calls of one length, 32 = 2 × 16 requests, and one setup identifier: a full call built for one height and sent at the other is then answered from the other layout's tables. The server cannot tell; a client always builds a call from the manifest of the height its route names. A short call's counts name one count a table, so counts built for one N are `400 bad-call` at another.",
    `- **A new column block** (the same rows, \`cols\` one block more): the request's length is unchanged and each answer is ${n(newBlock)} bytes longer, a full call of 32 answers ${n(32 * newBlock)} bytes longer. The setup identifier does not depend on the columns, so a wallet's requests do not change with a new block; it decodes the answers with the \`cols\` of the height its route names.`,
    "- **An empty table** (0 entries, its smallest shape): no block holds records, so a wallet downloads none of its masks (`masksToDownload` lists none) and has no record to read in it. A wallet that sends full calls still sends one full call to the name, of dummies, which the server answers as any call and the wallet does not decode; one that sends short calls sends none (`planCalls`).",
    "",
    "## The route's limit",
    "",
    `The route takes a body of at most ${n(limits.maxRequestBytes)} bytes: the longest full call of up to ${MAX_CALL_TABLES} tables the profile admits (${limits.requests} requests, N = 6, of ${n(requestBytes(p, p.maxRows))} bytes at ${n(p.maxRows)} rows); a short call is never longer than the full one. A larger body is refused \`413\` with the code \`request-too-large\` in UmbraDB's own envelope, before it is read whole, and the connection is closed: check the length before sending. UmbraDB reads a body up to the limit before the route checks anything, so a call is received whole even when its height is then refused (see [refusals.md](refusals.md)). A body under the limit that is not the call's length at the height is \`400 bad-call\`. An answer is at most ${n(limits.maxAnswerBytes)} bytes (${limits.requests} answers at ${n(p.maxCells / p.ring)} columns).`,
    "",
    "## Test vectors",
    "",
    "In `test/private-sync/vectors/calls/`; `test/private-sync/call-vectors.test.ts` runs them against the server's code. The JSON files a client runs against its own:",
    "",
    table(
      ["File", "Holds"],
      [
        [vectorLink("layouts.json"), "Per vector manifest and name with a table: N, R, both lengths, both totals, the bytes of every request and answer of the full call, and two short calls with theirs"],
        [vectorLink("plans.json"), "Read sets and the calls they give, full and short: per call and table its rows and how many of them are the wallet's, a short call's counts, the dummies drawn by a seeded source the vector names"],
      ],
    ),
    "",
    "The HTTP exchanges, in the format of [binary-routes.md](binary-routes.md#vectors), use the small test profile `tiny` (ring 16, 8 requests in a full call, so a full call is 688 bytes) and a stand-in scheme that hides nothing (a request carries its row in the clear after its 4-byte magic; an answer is a 4-byte magic, the first 4 bytes of its request's SHA-256, then filler). They show the framing, never IPIR+SP's bytes, whose vectors are the scheme's:",
    "",
    exchanges(["call.txt", "short-call.txt", "short-call-tables.txt", "bad-call.txt"]),
  ].join("\n")}\n`;
}

function masksDocument(): string {
  const masks: any[] = vector("masks.json").masks;
  const fifty = manifest("mod-shielded", "shielded-50-million.json");
  const ahead = manifest("mod-shielded", "shielded-table-0-ahead.json");
  const rows = masks.map((entry: any, i: number) => [
    MANIFESTS[i]![0],
    `${n(entry.sync.length)} (${n(entry.sync.length * entry.blockBytes)} bytes)`,
    entry.history.length === 0 ? "none" : `${n(entry.history.length)} (${n(entry.history.length * entry.blockBytes)} bytes)`,
  ]);
  const shielded = masks[0];
  // The masks file's header: the setup identifier a wallet computes, as its vectors give it.
  const setups: { hashInput: string }[] = JSON.parse(read(SETUP_IDENTIFIERS)).setups;
  const hashed = setups[0]!.hashInput.length / 2;
  if (setups.some((setup) => setup.hashInput.length / 2 !== hashed)) throw new Error(`every setup identifier of ${SETUP_IDENTIFIERS} hashes ${hashed} bytes`);
  return `${[
    "# Masks",
    "",
    "A table's masks are public: a wallet needs them to decode an answer, and downloads them once per state of each column block. This document is the masks route and which blocks a wallet downloads. It is written by `scripts/private-sync/calls-documents.ts` from the code and the vectors; a test fails when it differs.",
    "",
    "## The route",
    "",
    "- `GET /<area>/<height>/masks/<name>/<table>/<block>`: a height of the window, a name with a table at that height, a table k from 0 to `tables` − 1 and a column block from 0 to `cols` / `ring` − 1 (`maskRoute`). Any other name, table or block is `404` in UmbraDB's envelope, code `not-found`.",
    `- The answer is one column block's masks: ${n(masksBytes)} bytes under \`ipir-sp-1\`, two masks of ${p.maskBits / 2} bits for each of the block's ${n(p.ring)} columns, with no header.`,
    `- **The client's masks file.** A client decodes with a table's masks as one file: a header (its magic and the table's setup identifier), then every block's first mask in block order, then every block's second mask; [../ipir-sp/request-and-answer.md](../ipir-sp/request-and-answer.md#the-masks) gives its bytes. A wallet puts it together from the blocks it downloaded: for a table two blocks wide or more, the blocks' masks laid one after another decode nothing. The route serves no header, so a wallet computes the setup identifier itself: the SHA-256 of ${n(hashed)} bytes in which only the table's rows vary (the name's \`rows\` in the manifest), as [../ipir-sp/setup-identifier.md](../ipir-sp/setup-identifier.md#the-setup-identifier) gives it. [identifiers.json](../../../${SETUP_IDENTIFIERS}) holds those bytes and the identifier for each of the ${setups.length} row counts, to check a wallet's code against.`,
    "- It is served as any file route of UmbraDB (see [binary-routes.md](binary-routes.md)): whole (`200`, sent chunked) or one byte range by `Range` (`206`).",
    "- **No `ETag`.** The height in the path names one state of the block, so the bytes at a path never change. Send no `If-Match`: one naming a tag fails with `412`, since there is no tag to match; `If-Match: *` passes. (UmbraDB still sends `Cache-Control: no-store` on every answer of a route.)",
    "- The `genesis` parameter, required, and the refusals are those of the query route (`…/masks/<name>/<table>/<block>?genesis=<64 hex digits>`): see [refusals.md](refusals.md).",
    "",
    "## Which blocks a wallet downloads",
    "",
    "- **At a sync**: every block the route serves, 0 to `cols` / `ring` − 1, in every table that holds records of every name whose masks it keeps at a sync: those it queries at a sync, and the shielded `paths`, needed only to spend and read at a time of the wallet's own (`masksToDownload`, `blocksToDownload`). Every table of a name serves the blocks of its fullest table, table 0, and every answer is `cols` wide, so a table whose records stop a block short of table 0's still needs that block's masks (it holds zeros): the client takes a table's masks file only whole. Never only the blocks its own records are in, which would tell the server where they are: the list depends on the manifest alone.",
    "- **When it returns**: the blocks that changed since the manifest of its copy and every block served since, as [manifest.md](manifest.md#what-changed-since-the-wallets-copy) gives them (`changesSince`), so that it ends with the masks a fresh wallet downloads; after a rebuild or a split, every block of that name.",
    "- **The nullifier table only to read where a coin was spent.** A wallet learns that a coin is spent from the nullifier file's 7 bytes, so a sync downloads none of the nullifier table's masks. A wallet that shows where a coin was spent reads the table when it chooses, recommended on demand after its sync completes; a call to it shows the server that the wallet holds a coin the file shows spent, and, made the moment a spend arrives, when (see [../shielded/nullifier-record.md](../shielded/nullifier-record.md#reading-the-records-of-a-coin)). It downloads then the masks of every block the route serves of the nullifier tables at the height it reads (`nullifierReadMasks`), never only the block of its record, and keeps none of them after the read: a block's masks change when a record is written to it, and a returning wallet's list (`changesSince`) has none of this table's, so each read downloads them again at its own height.",
    `- **An empty table** lists no block: what a wallet sends it is in [calls.md](calls.md#a-call-is-built-for-the-height-its-route-names). The route still serves every block below \`cols\` / \`ring\`.`,
    "",
    `At the vector manifests (${vectorLink("masks.json")} lists every route):`,
    "",
    table(["Manifest", "Blocks at a sync", "Blocks to read where a coin was spent"], rows),
    "",
    `For example, at Mainnet's height ${n(shielded.height)} a shielded wallet downloads ${shielded.sync.map(code).join(", ")} after the area's prefix, each with its \`genesis\` parameter; at 50 million outputs a nullifier read downloads ${n(nullifierReadMasks(fifty).length)} blocks, every block of the ${fifty.names.nullifiers!.tables === 1 ? "one nullifier table" : `${fifty.names.nullifiers!.tables} nullifier tables`}. At ${n(ahead.names.commitments!.entries!)} outputs (\`shielded-table-0-ahead.json\` in the manifest vectors) table 0 of \`commitments\` holds records in ${blocksHolding(ahead, "commitments", 0)} blocks and tables 1 and 2 in ${blocksHolding(ahead, "commitments", 1)}; a wallet downloads ${blocksToDownload(ahead, "commitments")} of each, ${masksToDownload(ahead, ["commitments"]).length} in all.`,
    "",
    "## Test vectors",
    "",
    "In `test/private-sync/vectors/calls/`, served by the small test profile `tiny`, whose masks are 20 bytes a block:",
    "",
    exchanges(["masks.txt", "masks-range.txt"]),
  ].join("\n")}\n`;
}

/** The message of each refusal in the vectors, by code. */
function refusalMessages(): Map<string, string> {
  const out = new Map<string, string>();
  for (const c of vector("refusals.json").cases) {
    const body = c.body as { code?: string; message?: string; error?: { code: string; message: string } };
    const codeOf = body.code ?? body.error!.code;
    if (!out.has(codeOf)) out.set(codeOf, body.message ?? body.error!.message);
  }
  return out;
}

const WHAT_A_CLIENT_DOES: Readonly<Record<string, readonly [string, string]>> = {
  "not-ready": ["No height is published since the server started: after a restart it loads its tables first", "Waits `Retry-After` seconds, then reads the latest manifest (`manifest`, here the latest-manifest route) and asks at its height. Heights from before the restart are then `height-gone`"],
  "chain-changed": ["The request's `genesis` is not the server's: another chain, as when an undeployed chain restarts", "Drops every file of the module and syncs again from the manifest `manifest`"],
  "era-changed": ["`mod-dust` only: the height is below the first height of the ledger era the server serves", "Drops its Dust files and syncs Dust again from the new era's start, reading the manifest `manifest`"],
  "height-gone": ["The height is below the window's oldest: the window holds the heights published since the server started, up to the last 20", "Reads the manifest `manifest` (the height `latest`), downloads the masks of the blocks that changed, and sends the call again at `latest`"],
  "height-ahead": ["The height is above the latest the server serves; for the height after the latest, once the server has waited for it ([below](#the-next-height))", "Waits `Retry-After` seconds and asks again, or asks at `latest`"],
  "bad-call": ["A short call's counts that the name at the height does not have (one a table, from 0 to R, one at least), a body that is not the full call or the short call its counts name, or one holding a request the scheme refuses (its magic or setup identifier is not the table's)", "A bug of the client: builds the call again from the manifest of the height the route names"],
  "server-busy": ["Query route only, at any height: the server is making as many answers as it takes at a time", "Waits `Retry-After` seconds and sends the same call again, at the same height"],
  "height-busy": ["Query route only, at an older height of the window: the server must prepare that height's tables again to answer it, and prepares as many heights as it does at a time already. The latest height never needs it", "Reads the manifest `manifest` and sends the call at `latest`, as after `height-gone`; or waits `Retry-After` seconds and sends the same call again"],
  "not-found": ["A name with no table at the height (a submodule that did not start), a table at or above `tables`, a block at or above `cols` / `ring`", "Reads the manifest: what it lists is what the server serves. Not retried"],
};

function refusalsDocument(): string {
  const messages = refusalMessages();
  const order = ROUTE_REFUSALS.filter((r) => r.code !== "bad-call" && r.code !== "not-found" && r.code !== "server-busy" && r.code !== "height-busy").map((r) => code(r.code));
  if (ROUTE_REFUSALS.slice(-4).map((r) => r.code).join() !== "not-found,bad-call,server-busy,height-busy") throw new Error("the refusals' order is not the one this document states");
  const seconds: Readonly<Record<string, number>> = { "not-ready": DEFAULT_RETRY_AFTER.notReady, "height-ahead": DEFAULT_RETRY_AFTER.heightAhead, "server-busy": DEFAULT_RETRY_AFTER.serverBusy, "height-busy": DEFAULT_RETRY_AFTER.heightBusy };
  const rows = ROUTE_REFUSALS.map((r, i) => [
    `${i + 1}`,
    `${r.status}`,
    code(r.code),
    r.header === undefined ? "" : `\`Retry-After\` (${seconds[r.code]!} s by default)`,
    r.body ? "The refusals' body" : "UmbraDB's envelope",
    WHAT_A_CLIENT_DOES[r.code]![0],
  ]);
  const doRows = ROUTE_REFUSALS.map((r) => [code(r.code), WHAT_A_CLIENT_DOES[r.code]![1], `"${messages.get(r.code)}"`]);
  const gone = vector("refusals.json").cases.find((c: any) => c.body.code === "height-gone");
  return `${[
    "# Refusals of the query and masks routes",
    "",
    "What `POST …/<height>/query/<name>` and `GET …/<height>/masks/<name>/<table>/<block>` refuse, what each refusal carries and what a client does. It is written by `scripts/private-sync/calls-documents.ts` from the code (`src/private-sync/tables/refusals.ts`) and the vectors; a test fails when it differs.",
    "",
    "## The refusals",
    "",
    "Each is a standard HTTP status, with `Content-Type: application/json; charset=utf-8` and the JSON body `{ \"code\", \"message\", \"latest\", \"manifest\" }`:",
    "",
    "- `code`: the refusal, as below;",
    "- `message`: what happened, for a person; it never repeats what the request sent;",
    "- `latest`: the newest height the server serves, a JSON number; `null` before the first height is published;",
    "- `manifest`: the route of the manifest to read next, with the area's prefix: the manifest of height `latest` (`/shielded/3605000/manifest`), or the latest-manifest route (`/shielded/manifest`) before the first height.",
    "",
    `A request is checked in this order, the first that holds answering: ${order.join(", ")}; then a name, table or block that is not served (\`404\`); then, on the query route, the body (\`bad-call\`) and last the server's room: for one more answer (\`server-busy\`), then for an older height (\`height-busy\`). A body the scheme refuses may get either of the two first. So with no height published every request is \`not-ready\`, whatever its height or body, and a body of the wrong length at a height outside the window gets the height's refusal.`,
    "",
    `UmbraDB reads a query's body, up to the route's limit (${n(limits.maxRequestBytes)} bytes), before the route runs: a call is received whole even when its height, its name or its length is then refused, and a body over the limit is UmbraDB's \`413\` whatever its height (below). A client that is not sure of the height reads the manifest first, or sends a short call.`,
    "",
    table(["Order", "Status", "`code`", "Header", "Body", "When"], rows),
    "",
    `For example (${vectorLink("refusals.json")}): \`${JSON.stringify(gone.body)}\`.`,
    "",
    "### The next height",
    "",
    "A request for exactly the height after the latest waits: UmbraDB holds it until the module serves that height, then answers it as any other. If the height does not come within the server's limit (10 seconds by default, 20 at most, 0 for a server that does not wait), the client gets `height-ahead`.",
    "",
    "- **Such a request may take up to the limit to answer.** A client gives it a timeout above that: 30 seconds.",
    "- A height further ahead is refused without a wait. So is the next height while the server holds as many requests as it takes.",
    "- The other refusals of such a request (another chain's `genesis`, a name not served, a body of the wrong length) come after the wait too.",
    "- A height's manifest and a height's file ([generations.md](generations.md#the-routes)) wait in the same way.",
    "",
    "## What a client does",
    "",
    table(["`code`", "The client", "The message, from the vectors"], doRows),
    "",
    "**The `genesis` parameter.** A route names a height and nothing else of the wallet's state, so a server tells a wallet of another chain by the chain the wallet says it follows: the `genesis` query parameter, the 64 lower-case hex digits of the manifest's `genesis` its files are of, which both routes require. The genesis is public, so the parameter tells the server nothing. A request without it is refused `400 invalid-request` by UmbraDB before the route runs. Without the parameter an undeployed chain that restarts would leave a wallet of the old chain three cases, not two: `height-gone` below the new window, `height-ahead` above it, and inside it an answer from the new chain's tables, which the wallet would decode with the old chain's masks (the setup identifier is the same on both chains). With it, once a height is published, the wallet gets `chain-changed` at any height.",
    "",
    "## UmbraDB's own errors on these routes",
    "",
    "UmbraDB answers these itself, in its envelope `{ \"error\": { \"code\", \"message\" } }`. A client tells them from a refusal by the body: UmbraDB's always has `error`, a refusal has `code` at the top.",
    "",
    table(
      ["Status", "`code`", "When"],
      [
        ["400", "`invalid-request`", "A parameter the route cannot read: a height, table or block that is not a whole number from 0, a `genesis` missing or not 64 lower-case hex digits, a query parameter the route does not take"],
        ["404", "`not-found`", "A path no route has (a module that is not enabled), and a name, table or block the module does not serve (above)"],
        ["405", "`method-not-allowed`", "A `GET` to the query route or a `POST` to the masks route; `Allow` names the method"],
        ["412", "`precondition-failed`", "The masks route with an `If-Match` naming a tag: the masks have none"],
        ["413", "`request-too-large`", `A body over the query route's limit, ${n(limits.maxRequestBytes)} bytes, refused before the route runs, the connection then closed. It is UmbraDB's own answer, not a refusal of the module, so it has no \`latest\` or \`manifest\` (the design names it \`call-too-large\`)`],
        ["416", "`range-not-satisfiable`", "The masks route with a range none of whose bytes exist"],
        ["429", "`answer-too-large`", "An answer over the route's answer limit: never at the limits these routes declare"],
        ["500", "`internal-error`", "A failure of the server, never the request's; nothing of a half-made answer is sent"],
        ["503", "`no-committed-height`", "No block has committed yet in the database: before any module runs. Not the module's `not-ready`, and like every error of this table it has no `latest` or `manifest`"],
        ["504", "`query-timeout`", "The query route's answer was not made within the server's limit, 20 seconds by default. The same call may be sent again"],
      ],
    ),
    "",
    "Every answer of these routes, a refusal included, carries UmbraDB's chain-data headers: `X-Umbra-View: finalized`, `X-Umbra-Height` and `X-Umbra-Hash`. **`X-Umbra-Height` is the database's committed height, not the module's `latest`**: a sync module publishes a height after its block's work, so its `latest` can be lower (in the exchanges below, 101 against 100). A client reads heights from the manifest and the refusals' `latest`.",
    "",
    "## Test vectors",
    "",
    `${vectorLink("refusals.json")} holds each refusal with the module's state, the request, the status, the headers and the exact body, served from the Mainnet manifest vectors. The HTTP exchanges, in the format of [binary-routes.md](binary-routes.md#vectors), use the small test profile \`tiny\` (window 81 to 100, the Dust era from 95, the database at height 101):`,
    "",
    exchanges(["not-ready.txt", "chain-changed.txt", "era-changed.txt", "height-gone.txt", "height-ahead.txt", "bad-call.txt", "server-busy.txt", "height-busy.txt", "not-found.txt"]),
  ].join("\n")}\n`;
}

/** The three documents, by path, as this script writes them. */
export function callsDocuments(): Record<string, string> {
  return {
    [CALLS_DOCUMENTS.calls]: callsDocument(),
    [CALLS_DOCUMENTS.masks]: masksDocument(),
    [CALLS_DOCUMENTS.refusals]: refusalsDocument(),
  };
}

/** The documents whose committed text is not what this script writes. */
export function staleCallsDocuments(): string[] {
  return Object.entries(callsDocuments())
    .filter(([path, text]) => {
      try {
        return read(path) !== text;
      } catch {
        return true;
      }
    })
    .map(([path]) => path);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    const stale = staleCallsDocuments();
    if (stale.length > 0) {
      console.error(`${stale.join(", ")} stale: run node --import tsx scripts/private-sync/calls-documents.ts`);
      process.exit(1);
    }
  } else {
    for (const [path, text] of Object.entries(callsDocuments())) writeFileSync(REPOSITORY + path, text);
  }
}
