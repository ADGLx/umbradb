import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  type Allocation,
  allocationFor,
  describeName,
  IPIR_SP_1,
  type Manifest,
  MANIFEST_NAMES,
  ManifestError,
  manifestNames,
  NAME_FIELDS,
  namedTable,
  parseManifest,
  servedCols,
  type SyncModule,
  tableOfName,
  writeManifest,
} from "../../../src/private-sync/tables/index.js";
import { labelEtagOf } from "../file-etag.js";

const VECTORS = new URL("../vectors/manifest/", import.meta.url);
const vector = (name: string): string => readFileSync(new URL(name, VECTORS), "utf8");
const h = (label: string): string => createHash("sha256").update(label).digest("hex");
/** The examples' chain: the genesis of every vector manifest. */
const GENESIS = { genesis: h("mainnet genesis") };
/** The Dust examples' ledger era. */
const DUST_ERA = { ...GENESIS, eraFirstHeight: 3346139 };
/** The `etag` an example manifest of `module` names for `name`: of a file whose bytes are the label "<module> <name> etag". */
const tag = (module: "mod-shielded" | "mod-dust", name: string): string =>
  labelEtagOf(module, module === "mod-dust" ? DUST_ERA : GENESIS, name, `${module} ${name} etag`);

/** The design's shielded example as it is printed, its "…" filled with the vector's values. */
const PRINTED_SHIELDED = `{
  "format": 1,
  "genesis": "${h("mainnet genesis")}",
  "height": 3605000,
  "blockHash": "${h("mainnet block 3605000")}",
  "blockTime": "2026-11-24T12:00:00Z",
  "oldestHeight": 3604981,
  "globalTtl": 3600,
  "profile": { "name": "ipir-sp-1", "ring": 2048, "cellBytes": 2, "maxRows": 32768, "maxCells": 1073741824, "callRequests": 32 },
  "commitments": { "fileBytes": 36, "tableBytes": 98,   "entries": 38053, "tables": 1, "rows": 2048, "cols": 2048, "etag": "${tag("mod-shielded", "commitments")}" },
  "nullifiers":  { "fileBytes": 7,  "tableBytes": 33,   "entries": 38053, "tables": 1, "rows": 2048, "cols": 2048, "etag": "${tag("mod-shielded", "nullifiers")}" },
  "paths":       { "fileBytes": 32, "tableBytes": 8192,                   "tables": 1, "rows": 2048, "cols": 4096,
                   "root": "${h("mod-shielded paths root")}", "openRoot": "${h("mod-shielded paths openRoot")}", "etag": "${tag("mod-shielded", "paths")}" },
  "date-map":    { "entries": 250, "etag": "${tag("mod-shielded", "date-map")}" }
}
`;

/**
 * The design's Dust example as it is printed (its \`paths\` at 6,144 × 28,672, the cheapest shape with no width limit),
 * "…" filled.
 */
const PRINTED_DUST = `{
  "format": 1,
  "genesis": "${h("mainnet genesis")}",
  "height": 3605000,
  "blockHash": "${h("mainnet block 3605000")}",
  "blockTime": "2026-11-24T12:00:00Z",
  "oldestHeight": 3604981,
  "globalTtl": 3600,
  "eraFirstHeight": 3346139,
  "parameters": { "nightDustRatio": "5000000000", "generationDecayRate": "8267", "dustGracePeriodSeconds": "10800" },
  "profile": { "name": "ipir-sp-1", "ring": 2048, "cellBytes": 2, "maxRows": 32768, "maxCells": 1073741824, "callRequests": 32 },
  "spends":           { "chunkEntries": 4096,                "entries": 923157, "etag": "${tag("mod-dust", "spends")}" },
  "paths":            { "fileBytes": 32, "tableBytes": 8192, "leaves": 933567,  "tables": 1, "rows": 6144, "cols": 28672,
                        "root": "${h("mod-dust paths root")}", "openRoot": "${h("mod-dust paths openRoot")}", "etag": "${tag("mod-dust", "paths")}" },
  "first-coins":      { "fileBytes": 4,  "tableBytes": 64,  "entries": 10410,  "tables": 1, "rows": 2048, "cols": 2048,
                        "changed": [[3604998]], "etag": "${tag("mod-dust", "first-coins")}" },
  "first-coins-changes": { "fileBytes": 8, "entries": 1240, "etag": "${tag("mod-dust", "first-coins-changes")}" },
  "generation-paths": { "fileBytes": 32, "tableBytes": 8192,                   "tables": 1, "rows": 2048, "cols": 4096,
                        "root": "${h("mod-dust generation-paths root")}", "openRoot": "${h("mod-dust generation-paths openRoot")}", "changed": [[3604998, 3604998]], "etag": "${tag("mod-dust", "generation-paths")}" },
  "date-map":         { "entries": 19, "etag": "${tag("mod-dust", "date-map")}" }
}`;

const json = (name: string): Record<string, any> => JSON.parse(vector(name));

/** Expects `value` refused as a manifest of `module`, with an issue matching `issue`. */
function refused(module: SyncModule, value: unknown, issue: RegExp): void {
  let error: unknown;
  try {
    parseManifest(module, value);
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(ManifestError);
  expect((error as ManifestError).issues.join("\n")).toMatch(issue);
}

describe("the manifest, described once as data", () => {
  it("lists each module's names in the design's order", () => {
    expect(manifestNames("mod-shielded").map((d) => d.name)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    expect(manifestNames("mod-dust").map((d) => d.name)).toEqual([
      "spends",
      "paths",
      "first-coins",
      "first-coins-changes",
      "generation-paths",
      "date-map",
    ]);
    expect(() => describeName("mod-shielded", "spends")).toThrow(/has no name spends/);
  });

  it("gives each name its fields in the canonical order, with the sizes its fields name", () => {
    for (const d of MANIFEST_NAMES) {
      const order = d.fields.map((f) => NAME_FIELDS.indexOf(f));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(d.fields.at(-1)).toBe("etag");
      expect(d.fields.includes("fileBytes")).toBe(d.fileBytes !== undefined);
      expect(d.fields.includes("chunkEntries")).toBe(d.chunkEntries !== undefined);
      expect(d.fields.includes("tableBytes")).toBe(d.tableBytes !== undefined);
      expect(d.fields.includes("root")).toBe(d.tree !== undefined);
      const table = tableOfName(d);
      if (table !== undefined) {
        expect(table.recordBytes).toBe(d.tableBytes);
        expect(namedTable(d.module, d.name)).toBe(table);
        expect(d.fields).toEqual(expect.arrayContaining(["tables", "rows", "cols"]));
        expect(table.layout === "groups").toBe(d.tree !== undefined);
      }
      if (d.tree !== undefined) expect(describeName(d.module, d.tree.name).fields).toContain(d.tree.field);
      expect(d.readAt !== undefined).toBe(table !== undefined);
      // A name has its own count, or the tree it follows: never both.
      expect([d.fields.includes("entries") || d.fields.includes("chunkEntries"), d.tree !== undefined].filter(Boolean)).toHaveLength(1);
    }
  });

  it("describes the nullifier file of 7 bytes a nullifier, and its table of records by position read only for a wallet's history", () => {
    expect(describeName("mod-shielded", "nullifiers")).toMatchObject({ fields: ["fileBytes", "tableBytes", "entries", "tables", "rows", "cols", "etag"], fileBytes: 7, tableBytes: 33, readAt: "history" });
    expect(() => describeName("mod-shielded", "nullifiers-next")).toThrow(/has no name nullifiers-next/);
    expect(namedTable("mod-shielded", "nullifiers").layout).toBe("records");
    expect(MANIFEST_NAMES.filter((d) => d.readAt === "history").map((d) => `${d.module} ${d.name}`)).toEqual(["mod-shielded nullifiers"]);
  });

  it("describes the shielded paths as needed only to spend, not queried at a sync; the Dust paths are read at every sync", () => {
    expect(MANIFEST_NAMES.filter((d) => d.readAt === "spend").map((d) => `${d.module} ${d.name}`)).toEqual(["mod-shielded paths"]);
    expect(describeName("mod-dust", "paths").readAt).toBe("sync");
  });

  it("names the tables whose records change in place as the ones carrying changed", () => {
    expect(MANIFEST_NAMES.filter((d) => d.fields.includes("changed")).map((d) => `${d.module} ${d.name}`)).toEqual([
      "mod-dust first-coins",
      "mod-dust generation-paths",
    ]);
  });

  it("has no entry for spends-chunks: its length follows from spends.entries", () => {
    expect(MANIFEST_NAMES.some((d) => d.name === "spends-chunks")).toBe(false);
  });
});

describe("the design's two examples", () => {
  it("the shielded example parses and writes back as the vector's canonical bytes", () => {
    const m = parseManifest("mod-shielded", PRINTED_SHIELDED);
    expect(m.module).toBe("mod-shielded");
    expect(m.profile).toBe(IPIR_SP_1);
    expect(Object.keys(m.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    expect(m.names.nullifiers).toEqual({ fileBytes: 7, tableBytes: 33, entries: 38053, tables: 1, rows: 2048, cols: 2048, etag: tag("mod-shielded", "nullifiers") });
    expect(m.names.paths).toEqual({
      fileBytes: 32,
      tableBytes: 8192,
      tables: 1,
      rows: 2048,
      cols: 4096,
      root: h("mod-shielded paths root"),
      openRoot: h("mod-shielded paths openRoot"),
      etag: tag("mod-shielded", "paths"),
    });
    expect(writeManifest(m)).toBe(vector("shielded-mainnet.json"));
  });

  it("the Dust example as printed is refused, its paths 14 blocks wide; at 10,240 × 16,384 it parses, and the server writes the served 4,096", () => {
    refused("mod-dust", PRINTED_DUST, /paths\.cols: 28672 columns are more than a group table's 16384 \(8 column blocks\)/);
    const allocated = parseManifest("mod-dust", PRINTED_DUST.replace('"rows": 6144, "cols": 28672', '"rows": 10240, "cols": 16384'));
    expect(allocated.names.paths).toMatchObject({ rows: 10240, cols: 16384 });
    expect(allocated.eraFirstHeight).toBe(3346139);
    expect(allocated.parameters).toEqual({ nightDustRatio: "5000000000", generationDecayRate: "8267", dustGracePeriodSeconds: "10800" });
    const served: Manifest = { ...allocated, names: { ...allocated.names, paths: { ...allocated.names.paths!, cols: 4096 } } };
    expect(writeManifest(served)).toBe(vector("dust-mainnet.json"));
  });

  it("every vector manifest round-trips byte for byte, compact with no final newline", () => {
    for (const [file, module] of [
      ["shielded-mainnet.json", "mod-shielded"],
      ["dust-mainnet.json", "mod-dust"],
      ["shielded-50-million.json", "mod-shielded"],
    ] as const) {
      const text = vector(file);
      expect(text.endsWith("}")).toBe(true);
      expect(text).not.toMatch(/\s/);
      expect(writeManifest(parseManifest(module, text))).toBe(text);
      expect(writeManifest(parseManifest(module, JSON.parse(text)))).toBe(text);
    }
  });

  it("two writers given the same values in another key order write identical bytes", () => {
    const m = parseManifest("mod-dust", vector("dust-mainnet.json"));
    const reversed = (o: Record<string, unknown>): Record<string, unknown> => Object.fromEntries(Object.entries(o).reverse());
    const other: Manifest = {
      ...(reversed({ ...m }) as unknown as Manifest),
      parameters: reversed({ ...m.parameters }) as unknown as Manifest["parameters"],
      profile: reversed({ ...m.profile }) as unknown as Manifest["profile"],
      names: Object.fromEntries(Object.entries(m.names).reverse().map(([k, v]) => [k, reversed({ ...v }) as any])),
    };
    expect(JSON.stringify(other)).not.toBe(JSON.stringify(m));
    expect(writeManifest(other)).toBe(writeManifest(m));
  });

  it("two servers at one count with one chunk write the same bytes, whenever each built its tables; their starts differ", () => {
    // At 400,000 commitments with the default chunk, one server built at 392,000 records and the other started at
    // 400,000: both have the allocation of the step that ends at 420,000, and serve 3 blocks of it.
    const { defaultChunk: chunk, recordBytes } = namedTable("mod-shielded", "commitments");
    const early = allocationFor(IPIR_SP_1, recordBytes, { entries: 392_000, chunk });
    const late = allocationFor(IPIR_SP_1, recordBytes, { entries: 400_000, chunk });
    expect([early, late]).toEqual([1, 2].map(() => ({ tables: 1, rows: 4096, cols: 6144, capacity: 420_000 })));
    const m = parseManifest("mod-shielded", vector("shielded-mainnet.json"));
    const at = (b: Allocation, more: Partial<Manifest> = {}): Manifest => {
      const cols = servedCols(IPIR_SP_1, recordBytes, b, 400_000);
      return { ...m, names: { ...m.names, commitments: { ...m.names.commitments!, entries: 400_000, tables: b.tables, rows: b.rows, cols } }, ...more };
    };
    expect(writeManifest(at(late))).toBe(writeManifest(at(early)));
    // The window of the server that started later goes less far back.
    const later = at(late, { oldestHeight: m.height });
    expect(m.oldestHeight).toBeLessThan(m.height);
    expect(writeManifest(later)).not.toBe(writeManifest(at(early)));
    expect(JSON.parse(writeManifest(later))).toEqual({ ...JSON.parse(writeManifest(at(early))), oldestHeight: m.height });
    // Another chunk is another shape.
    expect(allocationFor(IPIR_SP_1, recordBytes, { entries: 400_000, chunk: 5000 })).toMatchObject({ rows: 2048, cols: 10_240 });
  });

  it("an absent name is not in the document; the rest still parses", () => {
    const value = json("shielded-mainnet.json");
    delete value.nullifiers;
    const m = parseManifest("mod-shielded", value);
    expect(Object.keys(m.names)).toEqual(["commitments", "paths", "date-map"]);
    expect(writeManifest(m)).not.toContain("nullifiers");
  });
});

describe("the parser's refusals", () => {
  it("refuses text that is not JSON", () => {
    refused("mod-shielded", "{", /not JSON/);
  });

  it("refuses an unknown format", () => {
    refused("mod-shielded", { ...json("shielded-mainnet.json"), format: 2 }, /^format: /m);
  });

  it("refuses another profile's name", () => {
    const value = json("shielded-mainnet.json");
    value.profile.name = "ipir-sp-2";
    refused("mod-shielded", value, /profile\.name: "ipir-sp-2" is not a profile this client implements/);
  });

  it("refuses a profile value that differs from the name's", () => {
    const value = json("shielded-mainnet.json");
    value.profile.callRequests = 16;
    refused("mod-shielded", value, /profile\.callRequests: 16 is not 32/);
  });

  it("refuses a field the name must not have", () => {
    const value = json("shielded-mainnet.json");
    value.paths.entries = 149;
    refused("mod-shielded", value, /paths: Unrecognized key: "entries"/);
    const leaves = json("shielded-mainnet.json");
    leaves.commitments.changed = [[3604998]];
    refused("mod-shielded", leaves, /commitments: Unrecognized key: "changed"/);
  });

  it("refuses the Dust fields in a shielded manifest, and an unknown name", () => {
    refused("mod-shielded", { ...json("shielded-mainnet.json"), eraFirstHeight: 1 }, /Unrecognized key: "eraFirstHeight"/);
    refused("mod-shielded", { ...json("shielded-mainnet.json"), spends: json("dust-mainnet.json").spends }, /Unrecognized key: "spends"/);
    // The nullifier file is one part: a second one is no name of the format.
    refused("mod-shielded", { ...json("shielded-mainnet.json"), "nullifiers-next": { fileBytes: 3, etag: tag("mod-shielded", "nullifiers-next") } }, /Unrecognized key: "nullifiers-next"/);
  });

  it("refuses a missing field", () => {
    const value = json("dust-mainnet.json");
    delete value["first-coins"].changed;
    refused("mod-dust", value, /first-coins\.changed: /);
    const top = json("dust-mainnet.json");
    delete top.eraFirstHeight;
    refused("mod-dust", top, /^eraFirstHeight: /m);
  });

  it("refuses a key written twice in one object, naming it, whichever value JSON.parse would keep", () => {
    const text = vector("shielded-mainnet.json");
    refused("mod-shielded", text.replace('"height":3605000', '"height":1,"height":3605000'), /^height: written twice in one object$/m);
    refused("mod-shielded", text.replace('"entries":38053,"tables":1', '"entries":38053,"entries":38053,"tables":1'), /^commitments\.entries: written twice/m);
    // The same key spelled with an escape is the same key.
    refused("mod-shielded", text.replace('"height":3605000', '"h\\u0065ight":1,"height":3605000'), /^height: written twice/m);
    refused("mod-dust", vector("dust-mainnet.json").replace('"generationDecayRate":"8267"', '"generationDecayRate":"8267","generationDecayRate":"8267"'), /^parameters\.generationDecayRate: written twice/m);
  });

  it("refuses a text that is not an object, and finds a key written twice in an object inside an array", () => {
    refused("mod-shielded", '"a manifest"', /^\(manifest\): /m);
    refused("mod-shielded", '["height", {"height":1,"height":2}, ["x"]]', /^height: written twice in one object$/m);
    refused("mod-shielded", '["height", "height", {"height":1}]', /^\(manifest\): /m);
  });

  it("takes a key once per object: the same key in two objects, white space and a key's text inside a string are not repeats", () => {
    expect(() => parseManifest("mod-shielded", vector("shielded-mainnet.json"))).not.toThrow();
    expect(() => parseManifest("mod-shielded", PRINTED_SHIELDED)).not.toThrow();
    // A profile name holding a key's text: refused for the profile, never as a key written twice.
    let error: ManifestError | undefined;
    try {
      parseManifest("mod-shielded", vector("shielded-mainnet.json").replace('"name":"ipir-sp-1"', '"name":"x\\",\\"height\\":1,\\"y\\":{\\""'));
    } catch (e) {
      error = e as ManifestError;
    }
    expect(error!.issues).toEqual(['profile.name: "x\\",\\"height\\":1,\\"y\\":{\\"" is not a profile this client implements']);
  });

  it("refuses a non-integer count, a count past 2^53 and a number written as a string", () => {
    const value = json("shielded-mainnet.json");
    value.commitments.entries = 38053.5;
    refused("mod-shielded", value, /commitments\.entries: /);
    refused("mod-shielded", vector("shielded-mainnet.json").replace('"height":3605000', '"height":9007199254740993'), /^height: /m);
    refused("mod-shielded", { ...json("shielded-mainnet.json"), height: "3605000" }, /^height: /m);
    refused("mod-shielded", { ...json("shielded-mainnet.json"), globalTtl: -1 }, /^globalTtl: /m);
  });

  it("refuses a file or record size other than the format's", () => {
    const value = json("shielded-mainnet.json");
    value.commitments.fileBytes = 32;
    refused("mod-shielded", value, /commitments\.fileBytes: /);
    const chunk = json("dust-mainnet.json");
    chunk.spends.chunkEntries = 2048;
    refused("mod-dust", chunk, /spends\.chunkEntries: /);
    const entry = json("shielded-mainnet.json");
    entry.nullifiers.fileBytes = 4;
    refused("mod-shielded", entry, /nullifiers\.fileBytes: /);
    const record = json("shielded-mainnet.json");
    record.nullifiers.tableBytes = 36;
    refused("mod-shielded", record, /nullifiers\.tableBytes: /);
  });

  it("refuses hashes that are not 64 lower-case hex digits, a malformed time and a Dust parameter past 64 bits", () => {
    refused("mod-shielded", { ...json("shielded-mainnet.json"), genesis: `0x${h("x").slice(2)}` }, /^genesis: /m);
    refused("mod-shielded", { ...json("shielded-mainnet.json"), blockHash: h("x").toUpperCase() }, /^blockHash: /m);
    refused("mod-shielded", { ...json("shielded-mainnet.json"), blockTime: "2026-11-24T12:00:00.000Z" }, /^blockTime: /m);
    refused("mod-shielded", { ...json("shielded-mainnet.json"), blockTime: "2026-02-30T12:00:00Z" }, /^blockTime: a real time/m);
    const value = json("dust-mainnet.json");
    value.parameters.nightDustRatio = "18446744073709551616";
    refused("mod-dust", value, /parameters\.nightDustRatio: at most 2\^64/);
    value.parameters.nightDustRatio = "05";
    refused("mod-dust", value, /parameters\.nightDustRatio: a decimal integer/);
    value.parameters.nightDustRatio = 5;
    refused("mod-dust", value, /parameters\.nightDustRatio: /);
  });

  it("refuses oldestHeight above height, and an era starting above the height", () => {
    refused("mod-shielded", { ...json("shielded-mainnet.json"), oldestHeight: 3605001 }, /oldestHeight: 3605001 is above height 3605000/);
    refused("mod-dust", { ...json("dust-mainnet.json"), eraFirstHeight: 3605001 }, /eraFirstHeight: 3605001 is above height/);
  });

  it("refuses cols not a multiple of the ring, rows above maxRows, and rows × cols above maxCells", () => {
    const cols = json("shielded-mainnet.json");
    cols.commitments.cols = 3000;
    refused("mod-shielded", cols, /commitments: 2048 × 3000 is not a table of ipir-sp-1/);
    const rows = json("shielded-mainnet.json");
    rows.commitments.rows = 34816;
    refused("mod-shielded", rows, /commitments: 34816 × 2048 is not a table/);
    const cells = json("shielded-mainnet.json");
    cells.commitments.rows = 32768;
    cells.commitments.cols = 34816;
    refused("mod-shielded", cells, /commitments: 32768 × 34816 is not a table/);
  });

  it("refuses columns too few for the records, and accepts more", () => {
    const few = json("shielded-50-million.json");
    few.commitments.cols = 38912;
    refused("mod-shielded", few, /commitments\.cols: 38912 columns do not hold 50000000 records in 3 tables of 20480 rows \(40960 needed\)/);
    const groups = json("shielded-50-million.json");
    groups.paths.cols = 12288;
    refused("mod-shielded", groups, /paths\.cols: 12288 columns do not hold 195313 records in 2 tables of 24576 rows \(16384 needed\)/);
    const more = json("shielded-mainnet.json");
    more.commitments.cols = 4096;
    expect(parseManifest("mod-shielded", more).names.commitments!.cols).toBe(4096);
  });

  it("refuses a group table wider than 8 column blocks, even with columns to spare", () => {
    const wide = json("shielded-50-million.json");
    wide.paths.cols = 20480;
    refused("mod-shielded", wide, /paths\.cols: 20480 columns are more than a group table's 16384 \(8 column blocks\)/);
    // One table of 16,384 × 49,152 holds the 195,313 groups in 2^30 cells, but 24 blocks wide.
    const one = json("shielded-50-million.json");
    Object.assign(one.paths, { tables: 1, rows: 16384, cols: 49152 });
    refused("mod-shielded", one, /paths\.cols: 49152 columns are more than a group table's 16384/);
    const dust = json("dust-mainnet.json");
    dust["generation-paths"].cols = 20480;
    dust["generation-paths"].changed = [Array(10).fill(3604998)];
    refused("mod-dust", dust, /generation-paths\.cols: 20480 columns are more than a group table's 16384/);
    // A table of records one block wide may be wider.
    const commitments = json("shielded-50-million.json");
    commitments.commitments.cols = 49152;
    expect(parseManifest("mod-shielded", commitments).names.commitments!.cols).toBe(49152);
    const at = json("shielded-mainnet.json");
    at.paths.cols = 16384;
    expect(parseManifest("mod-shielded", at).names.paths!.cols).toBe(16384);
  });

  it("refuses more tables than a call has requests: each table needs one of the call's 32", () => {
    for (const tables of [4_294_967_295, 2 ** 53 - 1, 33]) {
      refused("mod-shielded", vector("shielded-mainnet.json").replace('"entries":38053,"tables":1', `"entries":38053,"tables":${tables}`), new RegExp(`^commitments\\.tables: ${tables} tables are more than the 32 requests of a call`, "m"));
    }
    const most = json("shielded-mainnet.json");
    most.commitments.tables = 32;
    expect(parseManifest("mod-shielded", most).names.commitments!.tables).toBe(32);
    const m = parseManifest("mod-shielded", vector("shielded-mainnet.json"));
    expect(() => writeManifest({ ...m, names: { ...m.names, paths: { ...m.names.paths!, tables: 33 } } })).toThrow(/paths\.tables: 33 tables are more than/);
  });

  it("refuses a name whose file would pass 2^53 − 1 bytes", () => {
    const value = json("dust-mainnet.json");
    value["first-coins-changes"].entries = 2 ** 53 - 1;
    refused("mod-dust", value, /^first-coins-changes: 9007199254740991 entries of 8 bytes pass 2\^53 − 1 bytes/m);
    value["first-coins-changes"].entries = Math.floor(Number.MAX_SAFE_INTEGER / 8);
    expect(parseManifest("mod-dust", value).names["first-coins-changes"]!.entries).toBe(1_125_899_906_842_623);
  });

  it("refuses a group table's columns that are not whole units of two blocks", () => {
    const value = json("shielded-mainnet.json");
    value.paths.cols = 6144;
    refused("mod-shielded", value, /paths\.cols: 6144 is not whole units of 4096 columns/);
  });

  it("refuses more nullifiers than the columns hold, as for any table of records by key", () => {
    const full = json("shielded-mainnet.json");
    full.nullifiers.entries = 2048 * 120 + 1;
    refused("mod-shielded", full, /nullifiers\.cols: 2048 columns do not hold 245761 records in 1 tables of 2048 rows \(4096 needed\)/);
    const most = json("shielded-mainnet.json");
    most.nullifiers.entries = 2048 * 120;
    expect(parseManifest("mod-shielded", most).names.nullifiers!.entries).toBe(245_760);
    // Any row count the profile admits: the table is not cut by bits.
    const rows = json("shielded-mainnet.json");
    rows.nullifiers.rows = 6144;
    expect(parseManifest("mod-shielded", rows).names.nullifiers!.rows).toBe(6144);
  });

  it("refuses changed of the wrong shape, or with a height above the manifest's", () => {
    const tables = json("dust-mainnet.json");
    tables["first-coins"].changed = [[3604998], [3604998]];
    refused("mod-dust", tables, /first-coins\.changed: 2 lists for 1 tables/);
    const blocks = json("dust-mainnet.json");
    blocks["generation-paths"].changed = [[3604998]];
    refused("mod-dust", blocks, /generation-paths\.changed\[0\]: 1 heights for 2 column blocks/);
    const later = json("dust-mainnet.json");
    later["first-coins"].changed = [[3605001]];
    refused("mod-dust", later, /first-coins\.changed\[0\]: a height above 3605000/);
  });

  it("refuses a group table whose tree size is in a name that is absent", () => {
    const shielded = json("shielded-mainnet.json");
    delete shielded.commitments;
    refused("mod-shielded", shielded, /paths: its tree's size is commitments\.entries, which the manifest does not have/);
    const dust = json("dust-mainnet.json");
    delete dust["first-coins"];
    refused("mod-dust", dust, /generation-paths: its tree's size is first-coins\.entries/);
  });

  it("names every problem at once", () => {
    const value = json("shielded-mainnet.json");
    value.oldestHeight = 3605001;
    value.nullifiers.entries = 245_761;
    let error: ManifestError | undefined;
    try {
      parseManifest("mod-shielded", value);
    } catch (e) {
      error = e as ManifestError;
    }
    expect(error!.issues).toHaveLength(2);
    expect(error!.message).toMatch(/^invalid manifest: oldestHeight: .*; nullifiers\.cols: /);
  });

  it("the writer refuses what the parser refuses, so a server never writes it", () => {
    const m = parseManifest("mod-shielded", vector("shielded-mainnet.json"));
    expect(() => writeManifest({ ...m, oldestHeight: m.height + 1 })).toThrow(ManifestError);
    expect(() => writeManifest({ ...m, names: { ...m.names, spends: { chunkEntries: 4096, entries: 1, etag: tag("mod-dust", "spends") } } })).toThrow(
      /Unrecognized key: "spends"/,
    );
    expect(() => writeManifest({ ...m, names: { ...m.names, paths: { ...m.names.paths!, entries: 1 } } })).toThrow(/Unrecognized key: "entries"/);
    expect(() => writeManifest(m, [])).toThrow(/not a profile this client implements/);
  });
});
