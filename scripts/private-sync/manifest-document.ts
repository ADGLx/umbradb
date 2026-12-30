/**
 * Writes the client document of the manifest, `docs/private-sync/common/manifest.md`, from the table layer's code
 * (`src/private-sync/tables/`) and the manifest vectors (`test/private-sync/vectors/manifest/`): the names and fields
 * from the manifest's description, every number from the derivation functions run on the vector manifests.
 * `test/private-sync/tables/manifest-document.test.ts` fails when the committed document differs from what this
 * writes.
 *
 *     node --import tsx scripts/private-sync/manifest-document.ts           # writes the document
 *     node --import tsx scripts/private-sync/manifest-document.ts --check   # exits 1 when it is stale
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  allocationFor,
  blockMasksBytes,
  blocksHolding,
  blocksOfLeaves,
  blocksToDownload,
  callOf,
  type Changes,
  changesSince,
  COMMITMENT_TAG_BYTES,
  entryRange,
  fileLength,
  FIRST_COIN_MAP_ENTRY_BYTES,
  GROUP_TABLE_MAX_BLOCKS,
  groupsOf,
  IPIR_SP_1,
  type Manifest,
  MANIFEST_FORMAT,
  MANIFEST_NAMES,
  manifestJson,
  manifestNames,
  masksOf,
  masksToDownload,
  NAME_FIELDS,
  namedTable,
  NULLIFIER_ENTRY_BYTES,
  NULLIFIER_RECORD,
  nullifierReadMasks,
  parseManifest,
  pathOf,
  placeKey,
  recordsIn,
  servedCols,
  setupInputs,
  spendChunks,
  SPEND_PREFIX_BYTES,
  spendEntry,
  type SyncModule,
  tableOfName,
  tablesOf,
  treeSize,
  dateStart,
  SUGGESTED_STEP_BACK_DAYS,
  TABLE_FIELDS,
} from "../../src/private-sync/tables/index.js";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
/** The document this script writes, relative to the repository. */
export const MANIFEST_DOCUMENT = "docs/private-sync/common/manifest.md";
const VECTORS = "test/private-sync/vectors/manifest/";

const read = (path: string): string => readFileSync(REPOSITORY + path, "utf8");
const vector = (file: string): any => JSON.parse(read(VECTORS + file));
const manifest = (module: SyncModule, file: string): Manifest => parseManifest(module, read(VECTORS + file));
/** The shielded vector whose table 0 of `commitments` holds a block of records more than tables 1 and 2. */
const tableZeroAhead = (): Manifest => manifest("mod-shielded", "shielded-table-0-ahead.json");
/** The chunk of `commitments` that gives it its shape: at the default one the rule gives another. */
const AHEAD_CHUNK = 2_500_000;

/** 38053 → "38,053". */
const n = (x: number): string => String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const code = (s: string): string => `\`${s}\``;
const range = ([a, b]: readonly [number, number]): string => `[${n(a)}, ${n(b)})`;

/** A manifest as the design prints it: one line per top-level key, each value inline, hashes shortened. */
function pretty(m: Manifest): string {
  const inline = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(inline).join(", ")}]`;
    if (v !== null && typeof v === "object") return `{ ${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}: ${inline(x)}`).join(", ")} }`;
    if (typeof v === "string" && /^[0-9a-f]{64}$/.test(v)) return JSON.stringify(`${v.slice(0, 8)}…`);
    return JSON.stringify(v);
  };
  const lines = Object.entries(manifestJson(m)).map(([k, v]) => `  ${JSON.stringify(k)}: ${inline(v)}`);
  return ["```jsonc", `// GET manifest of ${m.module}`, "{", lines.join(",\n"), "}", "```"].join("\n");
}

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
}

const FIELDS: readonly (readonly [string, string])[] = [
  ["`format`", `The manifest format's version, ${MANIFEST_FORMAT}. It also fixes groups of 256 leaves, the record layouts and the date map's format`],
  ["`genesis`", "The genesis hash. A wallet drops its files when it changes"],
  ["`height`, `blockHash`, `blockTime`", "The height served, its block's hash and time"],
  ["`oldestHeight`", "The oldest height a query may name; the window runs to `height`"],
  ["`globalTtl`", "`global_ttl` in force at the height, in seconds: how long the ledger keeps past roots. Under ledger 9 a shielded path of this height stays valid that long; a Dust path follows the roots in force at its spend's declared time, at most `dustGracePeriodSeconds` before the spend's block"],
  ["`eraFirstHeight` (Dust)", "The first height of the ledger era served; a new one drops the Dust files"],
  ["`parameters` (Dust)", "The Dust parameters in force at the height, as decimal strings"],
  ["`profile`", "The IPIR+SP profile: its `name`, and the values the name fixes that the rules use. A client built for another profile refuses it"],
  ["`<name>.fileBytes`", "The size of one entry of `file/<name>`; absent when its entries vary in size or it has no file"],
  ["`<name>.chunkEntries`", "Only for the Dust spend file: entries per chunk"],
  ["`<name>.tableBytes`", "The size of one record of `query/<name>`; absent when the name has no table, or its table is not served (with `tables`, `rows`, `cols` and `changed`)"],
  ["`<name>.entries`", "The entry count, which the file and the table share; absent for the group roots, which follow from their tree's size"],
  ["`<name>.leaves`", "Only for the Dust `paths`: the Dust commitment tree's size"],
  ["`<name>.tables`", "N: how many balanced tables the name is split into; at most `callRequests`, so that a call has a request for each"],
  ["`<name>.rows`, `<name>.cols`", `The shape every table of the name serves at the height: the rows of its allocation, and the columns of the blocks holding records in its fullest table, table 0, which every table serves (a block another table's records have not reached holds zeros). The same on every server with the same chunk for the name (\`table-layout.md\`, "Capacity, chunks and what changes at a rebuild"). A group table is at most ${GROUP_TABLE_MAX_BLOCKS} column blocks wide (${n(GROUP_TABLE_MAX_BLOCKS * IPIR_SP_1.ring)} columns, 4 groups a row)`],
  ["`<name>.root`, `<name>.openRoot`", "For a group table: the tree's root, and the root of the group still filling"],
  ["`<name>.changed`", "For a table whose records change in place: per table, per served column block, the last height at which any cell of the block changed, a record appended to it or one changed in place; a block no record has written yet carries the height its unit was first served"],
  ["`<name>.etag`", "The file's `etag` at the height, in hex: the SHA-256 of the chain's genesis, the ledger era (`eraFirstHeight`, 0 when absent), the module, the name and the SHA-256 of the file's bytes (`public-files.md`). The file route sends it as `ETag`"],
];

function namesSection(): string {
  const parts: string[] = [];
  for (const module of ["mod-shielded", "mod-dust"] as const) {
    const rows = manifestNames(module).map((d) => {
      const t = tableOfName(d);
      return [
        code(d.name),
        d.fields.map(code).join(", "),
        d.file,
        d.fileBytes !== undefined ? n(d.fileBytes) : d.chunkEntries !== undefined ? `chunks of ${n(d.chunkEntries)}` : "varies",
        t === undefined ? "no table" : `${n(t.recordBytes)} (${t.layout})`,
        d.key ?? "",
        d.readAt === undefined ? "" : d.readAt === "sync" ? "At a sync" : d.readAt === "spend" ? "To spend, at a time of the wallet's own; its masks kept at a sync" : "For a wallet's history",
        d.tree !== undefined ? `${code(`${d.tree.name}.${d.tree.field}`)} (tree size)` : "",
      ];
    });
    parts.push(
      `### ${code(module)}\n\n${table(["Name", "Fields", "`file/<name>` holds", "Entry bytes", "Record bytes", "Key", "Queried", "Count from"], rows)}`,
    );
  }
  const changed = MANIFEST_NAMES.filter((d) => d.fields.includes("changed")).map((d) => `${code(d.module)} ${code(d.name)}`);
  parts.push(
    [
      `- Names carrying \`changed\`: ${changed.join(" and ")}, whose records change in place. Every other table only appends records. \`changed\` counts an appended record as a change of its block, so a block that only gained records has the height of the last one, and a wallet reads it again by \`changed\` alone.`,
      `- \`nullifiers\` holds each nullifier's first ${NULLIFIER_ENTRY_BYTES} bytes, one entry per nullifier in chain order. A wallet compares them with each of its coins' nullifiers and collects every entry that matches, never only the first (two nullifiers can share their first ${NULLIFIER_ENTRY_BYTES} bytes): a match is taken as a spend, with no PIR read (\`nullifierMatches\`). It reads the file from the count it holds (or its date's pointer) to the end, never single entries.`,
      `- The nullifier table says where a coin was spent (its height and transaction), for a wallet that shows its history or must be certain: record i belongs to entry i of the file, so it is a table of records by key, the key being the entry's position. It is not queried at a sync, and the server requires no read of it: recommended, a wallet completes its sync first and reads it on demand, after downloading the masks of every block the route serves of its tables at that height. A call to it shows the server that the wallet holds a coin the file shows spent. It reads the records at all the positions its coin's nullifier matched, cuts each from its row as its ${NULLIFIER_RECORD.cellsBytes / IPIR_SP_1.cellBytes} cells, ${NULLIFIER_RECORD.cellsBytes} bytes (not at \`tableBytes\`, ${NULLIFIER_RECORD.bytes}), and keeps the one that completes the nullifier (\`settleNullifier\`). Cells that are no record (their byte ${NULLIFIER_RECORD.cellsBytes} not zero, which only a wrong answer gives: a stale or mixed answer, or masks of another height) count as a record that does not complete the nullifier, and \`settleNullifier\` gives their position back (\`unread\`); the wallet sends no call because of it, and its next read of the table, made when it reads anyway, reads every matching position again. It shows the coin unspent only after two reads at different heights in which no record completes the nullifier and none is given back, since one wrong answer can pass for other nullifiers' records; until then the coin stays as the file shows it, spent.`,
      "- `spends-chunks` has no entry: its length is ⌈`spends.entries` / 4,096⌉ × 8 bytes at the manifest's height, and the bytes written to it never change, so no field holds its tag. The file route sends its `etag` as `ETag` all the same (`public-files.md`), which no manifest names: a wallet reads its tail with no `If-Match` and checks its length against `spends.entries`; after a new era its `etag` is another, as every file's is.",
      "- A name whose submodule did not start is not in the manifest, and its routes answer 404. A group table needs the name that gives its tree's size: a manifest with `paths` and no `commitments`, or `generation-paths` and no `first-coins`, is refused.",
      `- A name whose table the server stopped serving keeps its file: its entry holds its file's fields only, and ${TABLE_FIELDS.map(code).join(", ")} are absent together (a manifest with some of them and not the others is refused). Its file is served as before; its query and masks routes answer 404, and a wallet lists no mask of it. A server stops serving a table when no layout of the tables a call takes holds its records (\`table-layout.md\`); a wallet keeps reading the file, and reads the table again when a later manifest holds its fields, downloading its masks then as for a table it never had.`,
    ].join("\n"),
  );
  return parts.join("\n\n");
}

/**
 * The files that carry part of a value a wallet compares with its own: each match is a candidate, settled with the
 * full data. The widths are the table layer's constants.
 */
function candidatesSection(): string {
  const chance = (bytes: number): string => `About once in 2^${8 * bytes} an entry and value`;
  const rows: string[][] = [
    ["`mod-shielded` `commitments`", `${COMMITMENT_TAG_BYTES} bytes of an output's element 0`, "The wallet's first pad for the entry's point", chance(COMMITMENT_TAG_BYTES), "The output's read record: the coin decrypted, its commitment recomputed", "[scan.md](../shielded/scan.md)"],
    ["`mod-shielded` `nullifiers`", `A nullifier's first ${NULLIFIER_ENTRY_BYTES} bytes`, "Each of the wallet's coins' nullifiers", chance(NULLIFIER_ENTRY_BYTES), "A match is taken as a spend; the nullifier record at each matching position settles it (`nullifierMatches`, `settleNullifier`)", "[nullifier-file.md](../shielded/nullifier-file.md)"],
    ["`mod-dust` `spends`", `A spent coin's nullifier's first ${SPEND_PREFIX_BYTES} bytes`, "The nullifier of the coin a chain is at", chance(SPEND_PREFIX_BYTES), "The check of every coin the walk reaches, in the sync's one call to `paths` (`findSpendPrefix`)", "[spend-file.md](../dust/spend-file.md)"],
    ["`mod-dust` `first-coins`", `The owner's Dust public key's first ${FIRST_COIN_MAP_ENTRY_BYTES} bytes`, "Each of the wallet's Dust keys", chance(FIRST_COIN_MAP_ENTRY_BYTES), "The first coin's record: its commitment computed and found in `paths` (`firstCoinMatches`)", "[first-coins.md](../dust/first-coins.md)"],
  ];
  return [
    "Four public files carry part of a value, which a wallet compares with values of its own. In each, a match is a candidate, never a proof: another value can share those bytes, and a server can write an entry that matches.",
    "",
    table(["File", "An entry holds", "Compared with", "A match by chance", "Settled by", "Its page"], rows),
    "",
    "- A wallet collects **every** matching entry of the range it reads, never only the first, and settles each with the full data. A match that does not settle is another's entry and is dropped. For a nullifier, a position whose cells are no record is given back by `settleNullifier`, and the coin stays as the file shows it, spent, with no call of its own; it is shown unspent only after two reads at different heights in which no record settles and none is given back, the second a read the wallet makes anyway.",
    "- Where a walk goes on from a match (a Dust chain through `spends`), each matching entry is a branch, and the branch the check confirms is kept.",
  ].join("\n");
}

function canonicalSection(): string {
  const top = ["format", "genesis", "height", "blockHash", "blockTime", "oldestHeight", "globalTtl", "eraFirstHeight", "parameters", "profile"];
  return [
    "The writer is canonical for given values: one set of values has one writing, in whatever order they come. Two servers at one height with the same names and chunks serve the same files and the same shapes, whenever each was started (`table-layout.md`, \"Capacity, chunks and what changes at a rebuild\"), and their manifests differ in two fields at most: `oldestHeight`, since each window starts where its server did, and `changed`, where a server gives the height it started at for a block no chain block has changed since. A wallet may read the manifest of one and send its calls to the other. Servers with other chunks have other shapes: a wallet that changes between them keeps its files, reads the new server's manifest, and downloads that server's masks again for every name whose `rows` or `tables` differ from its copy's; a call built for the other server's shape is refused with `400`.",
    "",
    "The writer:",
    "",
    `- orders the keys: the top level as ${top.map(code).join(", ")}; then the names in the module's order (${manifestNames("mod-shielded").map((d) => code(d.name)).join(", ")}; ${manifestNames("mod-dust").map((d) => code(d.name)).join(", ")}); in each name ${NAME_FIELDS.map(code).join(", ")}; in \`profile\` \`name, ring, cellBytes, maxRows, maxCells, callRequests\`; in \`parameters\` \`nightDustRatio, generationDecayRate, dustGracePeriodSeconds\`;`,
    "- writes compact JSON: no space or newline outside strings, and no final newline;",
    "- writes counts as JSON integers (each below 2^53), hashes, roots and etags as 64 lower-case hex digits without `0x`, `blockTime` as `YYYY-MM-DDTHH:MM:SSZ` in whole seconds, and the Dust parameters as decimal strings (they are 64-bit);",
    "- leaves out a field that does not apply to a name, and a name that is absent: never `null`.",
    "",
    "A reader accepts any JSON whitespace and key order; only the values count. It refuses a text with a key written twice in one object: JSON parsers differ on which of the two values it holds (the first, the last, or neither), so such a text would mean different things to different clients. The vector manifests are written in the canonical form, so a server's writer can be checked byte for byte against them.",
  ].join("\n");
}

function refusalsSection(): string {
  const cases: any[] = vector("refusals.json").cases;
  return [
    "A client checks a manifest before it uses it, and refuses it whole. It refuses:",
    "",
    ...cases.map((c, i) => `- ${c.why.charAt(0).toLowerCase()}${c.why.slice(1)} (${code(c.field)})${i === cases.length - 1 ? "." : ";"}`),
    "",
    `\`${VECTORS}refusals.json\` holds each as a manifest.`,
    "",
    "**A format or profile it does not know.** The client stops syncing that module and reports that it needs an update. It does not guess: another `format` may lay out files and records differently, and another profile builds requests the client cannot decode. It keeps the files it holds; the updated client reads the new manifest and works out what changed.",
  ].join("\n");
}

function rulesSection(s: Manifest, d: Manifest, f: Manifest): string {
  const ahead = tableZeroAhead();
  const c = tablesOf(s, "commitments");
  const p = tablesOf(s, "paths");
  const sg = groupsOf(s, "paths");
  const chunks = spendChunks(d);
  const spend = spendEntry(d, chunks.entries - 1);
  const newLeaves: [number, number] = [treeSize(s, "paths") - 33, treeSize(s, "paths")];
  const rows: string[][] = [
    ["Cells per record, E", "⌈`tableBytes` / `cellBytes`⌉", "`tablesOf(…).geometry`", `\`commitments\`: ${n(c.geometry.cellsPerRecord)}; \`paths\`: ${n(p.geometry.cellsPerRecord)}`],
    ["Blocks per record, S", "⌈E / `ring`⌉", "`tablesOf(…).geometry`", `\`commitments\`: ${c.geometry.blocksPerRecord}; \`paths\`: ${p.geometry.blocksPerRecord}`],
    ["Records per row of a block", "⌊`ring` / E⌋ when S = 1; one per S blocks otherwise", "`tablesOf(…).geometry`", `\`commitments\`: ${c.geometry.recordsPerRow}`],
    ["Records per block, P", "`rows` × records per row (per unit of S blocks)", "`tablesOf(…).recordsPerBlock`", `\`commitments\`: ${n(c.recordsPerBlock)}; \`paths\`: ${n(p.recordsPerBlock)}`],
    ["Tree size", "Shielded: `commitments.entries`. Dust commitments: `paths.leaves`. Generations: `first-coins.entries`", "`treeSize`", `${n(treeSize(s, "paths"))}; ${n(treeSize(d, "paths"))}; ${n(treeSize(d, "generation-paths"))}`],
    ["Records of a name", "`entries`; for a group table ⌈tree size / 256⌉ groups", "`tablesOf(…).records`", `\`commitments\`: ${n(c.records)}; \`nullifiers\`: ${n(tablesOf(s, "nullifiers").records)}; \`paths\`: ${n(p.records)}`],
    ["Key of a record", "`commitments`: the tree position. `paths`, `generation-paths`: the group, ⌊position / 256⌋. `first-coins`: the map index. `nullifiers`: the entry's position in `file/nullifiers`", "`placeKey`, `pathOf`", "Position 30,000: group 117"],
    ["Its table k, its index l", "k = key mod N; l = ⌊key / N⌋", "`placeKey`", `Position 30,000: k ${placeKey(s, "commitments", 30000).table}, l ${n(placeKey(s, "commitments", 30000).index)}`],
    ["Its unit b, row and slot", "b = ⌊l / P⌋; r = l mod P; row = ⌊r / records per row⌋; slot = r mod records per row", "`placeKey`", `Position 30,000: unit ${placeKey(s, "commitments", 30000).unit}, row ${placeKey(s, "commitments", 30000).row}, slot ${placeKey(s, "commitments", 30000).slot}`],
    ["Its columns and blocks", "From b × S × `ring` + slot × E, E of them; blocks b × S to b × S + S − 1", "`placeKey`", `Position 30,000: columns ${n(placeKey(s, "commitments", 30000).firstColumn)} to ${n(placeKey(s, "commitments", 30000).lastColumn)}`],
    ["A nullifier's entry", `Its first ${NULLIFIER_ENTRY_BYTES} bytes: entry i of \`file/nullifiers\` for the i-th nullifier in chain order. Two nullifiers can share them, so a wallet collects every entry its coin's nullifier matches, never only the first`, "`nullifierEntry`, `entryRange`, `nullifierMatches`", `Entry 38,052: bytes ${range(entryRange(s, "nullifiers", 38052))}`],
    ["A nullifier's record", `${NULLIFIER_RECORD.bytes} bytes: bytes ${NULLIFIER_ENTRY_BYTES} to 31 of the nullifier, then the height it was spent at and the transaction's index in that block, each u32 little-endian. Record i is the record of key i. A wallet reads the records at every position its coin's nullifier matched, and takes as its own the one whose first ${NULLIFIER_RECORD.nullifier[1]} bytes are its nullifier's bytes ${NULLIFIER_ENTRY_BYTES} to 31: its height and transaction are where the coin was spent. A record whose bytes differ is another nullifier's with the same first ${NULLIFIER_ENTRY_BYTES} bytes, or cells of a wrong answer; the coin is shown unspent only after two reads at different heights complete nothing. Its cells hold ${NULLIFIER_RECORD.cellsBytes} bytes, the last zero (the unused half of the last cell): \`readNullifierRecord\` takes the ${NULLIFIER_RECORD.bytes} bytes or the ${NULLIFIER_RECORD.cellsBytes}, and refuses a last byte that is not zero`, "`nullifierRecord`, `readNullifierRecord`, `settleNullifier`, `placeKey`", nullifierRecordExample(s)],
    ["Records in table k", "⌈(records − k) / N⌉", "`recordsIn`", `50 million, N = 3: ${[0, 1, 2].map((k) => n(recordsIn(f, "commitments", k))).join(", ")}`],
    ["Blocks holding records in table k", "⌈records in table k / P⌉ × S, at most `cols` / `ring`. Table 0's are the blocks every table serves", "`blocksHolding`", `\`commitments\` at ${n(ahead.names.commitments!.entries!)} outputs: ${[0, 1, 2].map((k) => blocksHolding(ahead, "commitments", k)).join(", ")}`],
    ["Masks a wallet downloads", "Every block the route serves, 0 to `cols` / `ring` − 1, in every table of every name holding records whose masks it keeps at a sync (every name with a table but `nullifiers`: those it queries at a sync, and the shielded `paths`, read at a time of its own), by `GET …/<height>/masks/<name>/<k>/<b>`: the same blocks in every table, also where a table's records stop a block short of table 0's, since every answer is `cols` wide and a client decodes a table's answers only with the masks of all of them. Never only the blocks its records are in. `nullifiers` is not queried at a sync and none of its masks is kept; a name with no record lists none", "`masksToDownload`, `blocksToDownload`, `syncNames`", `Shielded: ${masksToDownload(s).length} blocks, ${n(masksToDownload(s).length * blockMasksBytes(s.profile))} bytes; Dust: ${masksToDownload(d).length} blocks; \`commitments\` at ${n(ahead.names.commitments!.entries!)} outputs: ${masksOf(ahead, "commitments").length}, ${blocksToDownload(ahead, "commitments")} of each table`],
    ["Masks of a nullifier read", "Every block the route serves of every nullifier table at the height read, downloaded when the wallet reads where a coin was spent; never only the block of its record. None is kept after the read: the next read downloads them again at its own height", "`nullifierReadMasks`", `${nullifierReadMasks(s).length} block; at 50 million, ${nullifierReadMasks(f).length}`],
    ["Requests per table in a call", "⌈`callRequests` / N⌉", "`callOf`", `N = 1: ${callOf(s, "commitments").requestsPerTable}; N = 3: ${callOf(f, "commitments").requestsPerTable}`],
    ["Setup of table k", "The profile, `rows`, a seed and a snapshot of 32 zero bytes each (the setup without the column count); the identifier is the IPIR+SP library's", "`setupInputs`", `\`commitments\`: rows ${n(setupInputs(s, "commitments", 0).rows)}`],
    ["A leaf's block in its group's record", "Leaves 0 to 127 of a group are in its record's first block, 128 to 255 in its second (`ring` × `cellBytes` / 32 = 128 leaves a block). A read takes both blocks' masks: the lower path needs every leaf", "`pathOf`, `leavesPerBlock`", `Position 30,000: offset ${pathOf(s, "paths", 30000).offset}, block ${pathOf(s, "paths", 30000).leafBlock}; position 38,052: block ${pathOf(s, "paths", 38052).leafBlock}`],
    ["Blocks that new leaves change", "Leaves [a, b) of a group table's tree: per table, for each group holding some of them, only the half or halves they fall in", "`blocksOfLeaves`", `Leaves ${range(newLeaves)}: \`paths\` ${blocksOfLeaves(s, "paths", newLeaves).map((p) => `${p.table}/${p.block}`).join(", ")}`],
    ["Groups, and the group-roots file", "⌈tree size / 256⌉ groups in the table; the file holds the full ones, ⌊tree size / 256⌋; the group still filling has its root in `openRoot`", "`groupsOf`", `Shielded: ${n(sg.groups)} groups, ${n(sg.fullGroups)} in the file, group ${n(sg.openGroup!)} open`],
    ["Entry i of a file", "Bytes [i × `fileBytes`, (i + 1) × `fileBytes`)", "`entryRange`, `fileEntries`, `fileLength`", `\`commitments\` 30,000: ${range(entryRange(s, "commitments", 30000))}; the file: ${n(fileLength(s, "commitments"))} bytes`],
    ["Entry e of the Dust spend file", "Chunk k = ⌊e / `chunkEntries`⌋; its start is index entry k, bytes [8k, 8k + 8) of `spends-chunks`; skip e − k × `chunkEntries` entries of it", "`spendEntry`, `spendChunks`", `${n(chunks.entries)} spends: ${n(chunks.chunks)} chunks, ${n(chunks.openEntries)} in the open one, an index of ${n(chunks.indexBytes)} bytes; the last entry is chunk ${n(spend.chunk)}, index bytes ${range(spend.indexBytes)}`],
    ["Where a wallet starts", `Download the whole date map; T0 is its first 8 bytes; its date's day d = ⌊(date − T0) / 86,400⌋ kept within 0 and \`entries\` − 1; j = d − s, at least 0, s being a step back in days the wallet draws (below); pointer j is the sum of the pairs 0 to j; a map with no pair gives positions 0 and 0`, "`dateStart`", `${pointerExample()}`],
    ["What changed since the wallet's copy", "Below", "`changesSince`", ""],
  ];
  return [
    "`ring`, `cellBytes` and the other limits are the profile's; 256 is the group size `format` fixes. The table layout's own rules (the shape rule, balanced tables, capacity) are in `table-layout.md`; this table is what a wallet computes from a manifest. Each function is exported by `src/private-sync/tables/`; the last column is its value on the Mainnet manifests (the 50-million one where it says so).",
    "",
    table(["What", "Rule", "Function", "On Mainnet"], rows),
    "",
    `**The step back at a first sync.** The first byte a wallet asks of each file tells the server the day it starts from. Started at its date's exact pointer, a wallet would tell the server its date to within a day, and the same date at every first sync. So at every first sync a wallet draws a step back s from a cryptographic source, afresh, and starts s days before its date's day (never before day 0). It draws one s for that sync and uses it for every file of both modules: two independent draws would narrow the date to where both ranges meet. Suggested: a whole number of days from 0 to ${SUGGESTED_STEP_BACK_DAYS}, uniformly; the server then learns the date only to within ${SUGGESTED_STEP_BACK_DAYS + 1} days, for at most ${SUGGESTED_STEP_BACK_DAYS} days more of each file to download and scan. \`dateStart\` takes s and draws nothing itself.`,
  ].join("\n");
}

function nullifierRecordExample(s: Manifest): string {
  const t = tablesOf(s, "nullifiers");
  const at = placeKey(s, "nullifiers", 38052);
  return `E = ${t.geometry.cellsPerRecord}, ${t.geometry.recordsPerRow} a row of a block; record 38,052: row ${n(at.row)}, slot ${at.slot}, columns ${n(at.firstColumn)} to ${n(at.lastColumn)}`;
}

function pointerExample(): string {
  const v = vector("derived.json").datePointers;
  const c = v.cases.find((x: any) => x.stepBackDays === 2);
  const dated = dateStart(v.t0, v.pairs, c.date, 0);
  const start = dateStart(v.t0, v.pairs, c.date, c.stepBackDays);
  return `T0 + ${n(c.date - v.t0)} s is day ${dated.day}; ${c.stepBackDays} days back: day ${start.day}, positions ${start.positions.map(n).join(" and ")}`;
}

function examplesSection(): string {
  const { examples } = vector("examples.json");
  const out: string[] = [];
  {
    const e = examples[0];
    const m = manifest(e.module, e.manifest);
    const at = placeKey(m, "commitments", e.commitments.position);
    const t = tablesOf(m, "commitments");
    const path = pathOf(m, "paths", e.paths.position);
    out.push(
      [
        `1. **Mainnet, one table: a shielded output at position ${n(e.commitments.position)}** (\`${e.manifest}\`).`,
        `   - The match is \`commitments\` file bytes ${range(entryRange(m, "commitments", e.commitments.position))}.`,
        `   - Its record: E = ${t.geometry.cellsPerRecord}, ${t.geometry.recordsPerRow} per row, P = ${n(t.recordsPerBlock)}. Table ${at.table}, l = ${n(at.index)}, block ${at.unit}, row ${n(at.row)}, slot ${at.slot}: columns ${n(at.firstColumn)} to ${n(at.lastColumn)}. The request selects row ${n(at.row)} of ${n(t.rows)}; the wallet decodes those ${t.geometry.cellsPerRecord} columns with block ${at.firstBlock}'s masks.`,
        `   - Its path: group ${n(path.group)} (offset ${path.offset}, so its leaf is in block ${path.leafBlock}), \`paths\` record ${n(path.group)}: unit ${path.place.unit}, row ${n(path.place.row)}, blocks ${path.place.firstBlock} and ${path.place.lastBlock}. The upper siblings come from \`paths\` file entries 0 to ${n(path.fileEntries - 1)} and \`openRoot\` (group ${n(path.openGroup!)}).`,
      ].join("\n"),
    );
  }
  {
    const e = examples[1];
    const m = manifest(e.module, e.manifest);
    const at = placeKey(m, "commitments", e.commitments.position);
    const t = tablesOf(m, "commitments");
    const call = callOf(m, "commitments");
    const path = pathOf(m, "paths", e.paths.position);
    const pt = tablesOf(m, "paths");
    out.push(
      [
        `2. **50 million outputs, three tables: the output at position ${n(e.commitments.position)}** (\`${e.manifest}\`). One table would need ${n(t.records * t.geometry.cellsPerRecord)} cells; the manifest gives N = ${t.tables} at ${n(t.rows)} × ${n(t.cols)}, ${t.cols / m.profile.ring} blocks each.`,
        `   - The match is \`commitments\` file bytes ${range(entryRange(m, "commitments", e.commitments.position))}.`,
        `   - Its record: k = ${at.table}, l = ${n(at.index)}, P = ${n(t.recordsPerBlock)}: block ${at.unit}, row ${n(at.row)}, slot ${at.slot}, columns ${n(at.firstColumn)} to ${n(at.lastColumn)} of table ${at.table}.`,
        `   - The call: ${call.requestsPerTable} requests to each table, ${call.requests} in all. Masks: ${masksOf(m, "commitments").length} blocks.`,
        `   - Its path: group ${n(path.group)} is ${path.open ? "still filling, so its root is `openRoot`, not a file entry" : "full"}. \`paths\` has ${n(pt.records)} groups, more than one table of at most ${GROUP_TABLE_MAX_BLOCKS} blocks holds: N = ${pt.tables} at ${n(pt.rows)} × ${n(pt.cols)}. k = ${path.place.table}, l = ${n(path.place.index)}: unit ${path.place.unit}, row ${n(path.place.row)}, blocks ${path.place.firstBlock} and ${path.place.lastBlock} of table ${path.place.table}.`,
      ].join("\n"),
    );
  }
  {
    const e = examples[2];
    const m = manifest(e.module, e.manifest);
    const at = placeKey(m, "nullifiers", e.nullifiers.position);
    const t = tablesOf(m, "nullifiers");
    const call = callOf(m, "nullifiers");
    out.push(
      [
        `3. **50 million outputs, ${t.tables === 1 ? "one table" : `${t.tables} tables`}: where the nullifier at entry ${n(e.nullifiers.position)} was spent** (\`${e.manifest}\`). Its ${NULLIFIER_ENTRY_BYTES} bytes are \`nullifiers\` file bytes ${range(entryRange(m, "nullifiers", e.nullifiers.position))}, the one entry of the file that matched a coin of the wallet (with more, each is read the same way). \`nullifiers\` has N = ${t.tables} at ${n(t.rows)} × ${n(t.cols)}.`,
        `   - Its record: E = ${t.geometry.cellsPerRecord}, ${t.geometry.recordsPerRow} per row, P = ${n(t.recordsPerBlock)}. Table ${at.table}, l = ${n(at.index)}, block ${at.unit}, row ${n(at.row)}, slot ${at.slot}: columns ${n(at.firstColumn)} to ${n(at.lastColumn)}; the wallet takes it as its own when its first ${NULLIFIER_RECORD.nullifier[1]} bytes are its nullifier's bytes ${NULLIFIER_ENTRY_BYTES} to 31.`,
        `   - The call: ${call.requestsPerTable} requests to ${t.tables === 1 ? "the one table" : "each table"}, after the masks of every block of its tables (${nullifierReadMasks(m).length}). A wallet makes this read to show where its coin was spent, or to be certain of the spend; the file already took the match as a spend.`,
      ].join("\n"),
    );
  }
  {
    const e = examples[3];
    const m = manifest(e.module, e.manifest);
    const at = placeKey(m, "first-coins", e["first-coins"].key);
    const t = tablesOf(m, "first-coins");
    const path = pathOf(m, "paths", e.paths.position);
    const pt = tablesOf(m, "paths");
    const gen = pathOf(m, "generation-paths", e["generation-paths"].position);
    out.push(
      [
        `4. **Dust on Mainnet: a first coin at map index ${n(e["first-coins"].key)}** (\`${e.manifest}\`).`,
        `   - Its \`first-coins\` record: E = ${t.geometry.cellsPerRecord}, ${t.geometry.recordsPerRow} per row, P = ${n(t.recordsPerBlock)}: block ${at.unit}, row ${n(at.row)}, slot ${at.slot}, columns ${n(at.firstColumn)} to ${n(at.lastColumn)}. It gives the coin's commitment position, say ${n(e.paths.position)}.`,
        `   - The check and its path in one read: commitment group ${n(path.group)}, slot ${path.offset}. Dust \`paths\` serves ${n(pt.rows)} × ${n(pt.cols)} (the rows of its allocation, the columns that hold its ${n(pt.records)} groups): unit ${path.place.unit}, row ${n(path.place.row)}, blocks ${path.place.firstBlock} and ${path.place.lastBlock}; the commitment is bytes ${range(path.leafBytes)} of the 8 KB record, in its ${path.leafBlock === path.place.firstBlock ? "first" : "second"} half (block ${path.leafBlock}), and the other 255 give its lower siblings.`,
        `   - Its generation group ${n(gen.group)} is \`generation-paths\` row ${n(gen.place.row)}, blocks ${gen.place.firstBlock} and ${gen.place.lastBlock}, whose masks the wallet downloads again only when \`changed\` passes its copy.`,
      ].join("\n"),
    );
  }
  return [
    `\`${VECTORS}examples.json\` holds each example's inputs and expected values.`,
    "",
    out.join("\n"),
  ].join("\n");
}

function describeChanges(c: Changes): [string, string, string] {
  const files: string[] = [];
  const masks: string[] = [];
  for (const name of c.names) {
    const f = name.file;
    if (f?.kind === "entries") files.push(`${code(name.name)} entries ${f.entries.map(range).join(", ")}`);
    if (f?.kind === "chunks") files.push(`${code(name.name)} from chunk ${n(f.chunk)} (index bytes ${range(f.indexBytes)}), skipping ${n(f.skip)}`);
    if (f?.kind === "whole") files.push(`${code(name.name)} whole`);
    const why = name.why !== "updated" && c.restart === undefined ? ` (${name.why})` : "";
    if (name.masks.length > 6) masks.push(`${code(name.name)}: ${name.masks.length} blocks${why}`);
    else if (name.masks.length > 0) masks.push(`${code(name.name)} ${name.masks.map((p) => `${p.table}/${p.block}`).join(", ")}${why}`);
  }
  const restart = c.restart === undefined ? (c.dropped.length > 0 ? `drop ${c.dropped.map(code).join(", ")}` : "") : `new ${c.restart}: drop every file`;
  return [restart, files.join("; ") || "none", masks.join("; ") || "none"];
}

function changesSection(): string {
  const cases: any[] = vector("changes.json").cases;
  const rows = cases.map((k) => {
    const copy = parseManifest(k.module, k.copy);
    const now = parseManifest(k.module, k.now);
    return [k.name, ...describeChanges(changesSince(copy, now))];
  });
  return [
    "A returning wallet holds the manifest it last read. With the one it reads now it works out what to download, from the two manifests alone:",
    "",
    "- **Files**: from the count it holds to `entries` (a group-roots file: to the full groups), with `If-Match` the new `etag`. The Dust spend file from the start of the chunk holding its next entry. The date map, whose entries vary in size, whole when its `etag` changed; a returning wallet needs it only to start again from a date.",
    "- **Masks of a table whose records are appended** (`commitments`, both `paths`): per table, the blocks holding the records that changed. For `commitments` those are the new records. For a group table, the halves of the groups holding new leaves (`blocksOfLeaves`): a group's record is two blocks, leaves 0 to 127 in the first and 128 to 255 in the second, so a group already in the copy is read again only in the half or halves that gained leaves. A block that was full and stayed so is not read again.",
    "- **Masks of a table carrying `changed`** (`first-coins`, `generation-paths`): the blocks whose `changed` is above the copy's height, appended records included. For `generation-paths` the group roots of each changed unit u are read again too: entries u × P × N to (u + 1) × P × N − 1, every table's records of that unit, cut at the full groups.",
    "- **Every block new to the wallet**, in every table it keeps masks of: the blocks served now past those served in the copy, from the copy's `cols` / `ring` to `cols` / `ring` − 1 in every table (every block when the copy's name had no record). A record may have written none of them (a table behind table 0 serves its new blocks as zeros, and a new group unit's second half has no leaf until its group passes 128), but a fresh wallet downloads every block served, and so the returning wallet ends with the same masks. A block it held already, written since, is among the blocks above.",
    "- **No masks of `nullifiers`**, whatever changed in it (new nullifiers, a rebuild, a split): the nullifier table is not read at a sync, and a wallet keeps none of its masks between reads. A wallet that shows where a coin was spent downloads them then, every block served at the height it reads (`nullifierReadMasks`), and drops them after the read. A block's masks change when a record is written to it, so masks kept from an earlier read would decode a record of that block wrongly.",
    "- **Every mask of a name** when its `rows`, `tables` or the profile changed: a rebuild or a split moves every record. A new block within the same rows changes nothing else. The same when the copy served more blocks than the manifest: a server never narrows a layout it serves, so the copy is of another layout.",
    "- **Everything** when `genesis` changed (a new chain; its heights start again) or, for Dust, `eraFirstHeight` (a new ledger era): the wallet drops its files and reads every name from the start. A name the copy did not have is read whole; a name gone from the manifest is dropped.",
    "",
    `The cases of \`${VECTORS}changes.json\`, each a copy and a new manifest (masks as table/block, at the new height):`,
    "",
    table(["Case", "Restart or drop", "Files to read", "Masks to download"], rows),
  ].join("\n");
}

function vectorsSection(): string {
  const ahead = tableZeroAhead();
  const outputs = tablesOf(ahead, "commitments");
  /** Whether a server with `chunk` serves the vector's `commitments` in that shape. */
  const gives = (chunk: number): boolean => {
    const a = allocationFor(ahead.profile, outputs.recordBytes, { entries: outputs.records, chunk });
    return a.tables === outputs.tables && a.rows === outputs.rows && servedCols(ahead.profile, outputs.recordBytes, a, outputs.records) === outputs.cols;
  };
  if (!gives(AHEAD_CHUNK) || gives(namedTable("mod-shielded", "commitments").defaultChunk)) throw new Error("shielded-table-0-ahead.json: another chunk gives its shape");
  return table(
    ["File", "Holds"],
    [
      ["`shielded-mainnet.json`, `dust-mainnet.json`", "The two Mainnet manifests above, in the canonical form"],
      ["`shielded-50-million.json`", "A shielded manifest at 50 million outputs: `commitments` in 3 tables, `paths` in 2, `nullifiers` in 1"],
      ["`shielded-table-0-ahead.json`", `The same shapes at ${n(ahead.names.commitments!.entries!)} outputs, an earlier height: table 0 of \`commitments\` holds records in ${blocksHolding(ahead, "commitments", 0)} blocks, tables 1 and 2 in ${blocksHolding(ahead, "commitments", 1)}, and a wallet downloads the masks of all ${blocksToDownload(ahead, "commitments")} of each. A server with \`chunks.commitments\` at ${n(AHEAD_CHUNK)} publishes it; with the default chunk the rule gives other shapes there`],
      ["`examples.json`", "The four worked examples: inputs and expected values"],
      ["`derived.json`", "Per manifest and name: file entries and bytes, tables, records and blocks per table, the call, the setup inputs, groups, the masks to download at a sync and for a nullifier read; single entries' bytes, spend-file entries, date-map pointers, nullifier entries and records and what a record read at a position says, the block of a leaf and the blocks new leaves change. Recorded from the library, but the date pointers and the nullifier entries' and records' bytes, written by hand"],
      ["`changes.json`", "What changed since a copy: pairs of manifests and what a wallet reads again. Recorded from the library; each case is also checked against a fresh wallet's masks at the new height"],
      ["`refusals.json`", "Manifests a client refuses, each with the field at fault"],
      ["`etags.json`", "What each `etag` of these manifests stands for: per manifest and name, the label the file's bytes are, their SHA-256 and the etag, with the manifest's genesis, era and module; written with the `etag`s by `write-etags.ts` beside it"],
    ],
  );
}

/** The document, as this script writes it. */
export function manifestDocument(): string {
  const s = manifest("mod-shielded", "shielded-mainnet.json");
  const d = manifest("mod-dust", "dust-mainnet.json");
  const f = manifest("mod-shielded", "shielded-50-million.json");
  const dustPaths = tablesOf(d, "paths");
  const dustChunk = namedTable("mod-dust", "paths").defaultChunk;
  const dustBuild = allocationFor(d.profile, dustPaths.recordBytes, { entries: dustPaths.records!, chunk: dustChunk });
  return `${[
    "# The manifest",
    "",
    "One JSON document per sync module per height, holding only what a wallet cannot compute. Everything else follows from it by the rules below, which the server and a wallet both run (`src/private-sync/tables/`). A wallet reads it at `GET …/manifest` (the latest height) or `GET …/<height>/manifest` (a height inside the window), and its vectors are in `test/private-sync/vectors/manifest/`.",
    "",
    "This document is written by `scripts/private-sync/manifest-document.ts` from the code and the vectors; a test fails when it differs. To change it, change the script and run `node --import tsx scripts/private-sync/manifest-document.ts`. Sizes are in bytes; KB is 10^3 bytes. A range [a, b) holds a but not b.",
    "",
    "## The two manifests on Mainnet",
    "",
    `At height ${n(s.height)}, about 18 days into the Dust era. Hashes are shortened here; the vector files hold them whole. No file lies behind these examples: the genesis, the block hash and the roots are SHA-256 of labels, and each \`etag\` is the etag of a file whose bytes are a label (\`etags.json\` gives each, [public-files.md](public-files.md#the-etag) the etag), so anyone computes it again. The date map's and the change log's counts are illustrative too. The Dust parameters are ledger 9's initial ones.`,
    "",
    pretty(s),
    "",
    pretty(d),
    "",
    `- \`cols\` is the columns served. The Dust \`paths\` table is allocated ${n(dustBuild.rows)} × ${n(dustBuild.cols)} (its ${n(dustPaths.records!)} groups are below the first multiple of its chunk, ${n(dustBuild.capacity)}; at most ${GROUP_TABLE_MAX_BLOCKS} column blocks wide), and ${n(dustPaths.cols)} columns hold its groups: the server answers only those, and a wallet decodes an answer by \`cols\`, so the manifest gives ${n(dustPaths.cols)}. A reader accepts a \`cols\` larger than the records need, never a smaller one, nor a group table wider than ${n(GROUP_TABLE_MAX_BLOCKS * IPIR_SP_1.ring)} columns.`,
    `- On Mainnet a manifest is about 1.5 KB (these: ${n(read(`${VECTORS}shielded-mainnet.json`).length)} and ${n(read(`${VECTORS}dust-mainnet.json`).length)} bytes); as the chain grows only \`changed\` grows, by one height a served block.`,
    "",
    "## Fields",
    "",
    table(["Field", "Holds"], FIELDS),
    "",
    `The profile \`${IPIR_SP_1.name}\` fixes \`ring\` ${n(IPIR_SP_1.ring)}, \`cellBytes\` ${IPIR_SP_1.cellBytes}, \`maxRows\` ${n(IPIR_SP_1.maxRows)}, \`maxCells\` ${n(IPIR_SP_1.maxCells)} and \`callRequests\` ${IPIR_SP_1.callRequests} (\`table-layout.md\`).`,
    "",
    "## Names",
    "",
    "Each name is a file and its table sharing one index: entry i of `file/<name>` and the record of key i in `query/<name>` belong together. The manifest's description, as the code holds it:",
    "",
    namesSection(),
    "",
    "## Every match is a candidate",
    "",
    candidatesSection(),
    "",
    "## The canonical form",
    "",
    canonicalSection(),
    "",
    "## What a client refuses",
    "",
    refusalsSection(),
    "",
    "## Deriving the rest",
    "",
    rulesSection(s, d, f),
    "",
    "## Worked examples",
    "",
    examplesSection(),
    "",
    "## What changed since the wallet's copy",
    "",
    changesSection(),
    "",
    "## Test vectors",
    "",
    `In \`${VECTORS}\`; \`test/private-sync/tables/manifest-vectors.test.ts\` runs them against the server's code, and a client runs the same files against its own.`,
    "",
    vectorsSection(),
  ].join("\n")}\n`;
}

/** Whether the committed document is what this script writes. */
export function manifestDocumentIsCurrent(): boolean {
  return read(MANIFEST_DOCUMENT) === manifestDocument();
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    if (!manifestDocumentIsCurrent()) {
      console.error(`${MANIFEST_DOCUMENT} is stale: run node --import tsx scripts/private-sync/manifest-document.ts`);
      process.exit(1);
    }
  } else {
    writeFileSync(REPOSITORY + MANIFEST_DOCUMENT, manifestDocument());
  }
}
