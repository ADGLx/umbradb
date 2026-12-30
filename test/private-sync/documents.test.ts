import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { GROUP_SIZE } from "../../src/private-sync/merkle/index.js";
import { FILE_READ_BYTES } from "../../src/private-sync/tables/module/routes.js";
import { DEFAULT_WINDOW_HEIGHTS } from "../../src/private-sync/tables/follow/window.js";
import {
  answerBytes,
  blockMasksBytes,
  COMMITMENT_ENTRY_BYTES,
  entryRange,
  FIRST_COIN_CHANGE_BYTES,
  FIRST_COIN_MAP_ENTRY_BYTES,
  FIRST_COIN_RECORD_BYTES,
  IPIR_SP_1,
  MANIFEST_NAMES,
  masksBytes,
  NAME_FIELDS,
  NULLIFIER_ENTRY_BYTES,
  NULLIFIER_RECORD,
  pathOf,
  placeKey,
  READ_RECORD_BYTES,
  requestBytes,
  ROUTE_REFUSALS,
  SPEND_CHUNK_ENTRIES,
  SPEND_INDEX_ENTRY_BYTES,
  SPEND_MAGIC,
  tablesOf,
} from "../../src/private-sync/tables/index.js";
import { GENERATIONS_TOPIC } from "../../src/private-sync/tables/module/topic.js";
import {
  anchors,
  DOCS,
  docPages,
  GENERATED,
  glossary,
  INDEX,
  linkProblems,
  masksWithTag,
  nullifierLeftovers,
  busyAnswers,
  pageLinks,
  phraseHits,
  proseLines,
  reached,
  read,
  ROOT,
  SERVER_SIDE,
  sentences,
  slug,
  VECTORS,
  VECTORS_PAGE,
} from "./documents.js";
import { firstContactPage } from "./first-contact.js";
import { dustMainnet, shielded50Million, shieldedMainnet } from "./tables/manifests.js";

/**
 * The client documents of private sync (`docs/private-sync/`) as one set: the index reaches every page and every
 * vectors folder; every link resolves, its anchor to a heading; every format the library defines has a page the index
 * reaches; each thing has one name, spelt as the code spells it; the sizes a hand-written page gives are the table
 * layer's; no page holds the earlier nullifier design; a decoded answer is never called authenticated, and every
 * record has its row in `what-is-authenticated.md`; no client page holds a network rule of the server's side, and
 * every refusal's status is the routes'; and no page names a sync server but the one address line. Each check has
 * its negative control.
 */

const PAGES = docPages();
const ALL = [...PAGES, VECTORS_PAGE];
const HAND_WRITTEN = ALL.filter((p) => !GENERATED.includes(p));
const CLIENT = ALL.filter((p) => !SERVER_SIDE.includes(p));
const text = new Map(ALL.map((p) => [p, read(p)]));
const page = (p: string): string => text.get(p) ?? read(p);
const doc = (p: string): string => `${DOCS}/${p}`;

describe("the index reaches everything, and every link resolves", () => {
  it("every relative link resolves to a file, and its anchor to a heading", () => {
    expect(PAGES.length).toBeGreaterThan(40);
    expect(linkProblems(ALL, page)).toEqual([]);
  });

  it("every page and every vectors folder is reached from the index", () => {
    const seen = reached(INDEX, new Set(ALL), page);
    expect(PAGES.filter((p) => !seen.has(p))).toEqual([]);
    expect(seen.has(VECTORS_PAGE)).toBe(true);
    const folders = readdirSync(path.join(ROOT, VECTORS), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    const linked = [...seen].filter((f) => f.startsWith(`${VECTORS}/`)).map((f) => f.slice(VECTORS.length + 1).split("/")[0]);
    expect(folders.filter((f) => !linked.includes(f))).toEqual([]);
  });

  describe("negative controls", () => {
    it("a GitHub anchor: lower case, punctuation dropped, spaces as hyphens; repeats numbered", () => {
      expect(slug("What changed since the wallet's copy")).toBe("what-changed-since-the-wallets-copy");
      expect(slug("`file/paths`: the closed roots")).toBe("filepaths-the-closed-roots");
      expect(slug("Full or short: what the server learns")).toBe("full-or-short-what-the-server-learns");
      expect([...anchors("# A\n## B b\n```\n## not\n```\n## B b\n")]).toEqual(["a", "b-b", "b-b-1"]);
    });

    it("a link to a missing file or heading is a problem", () => {
      const pages: Record<string, string> = {
        [doc("x.md")]: "[a](common/calls.md#the-route) [b](common/nothing.md) [c](common/calls.md#nothing) [d](#here)\n## Here\n",
      };
      const t = (p: string): string => pages[p] ?? read(p);
      expect(linkProblems([doc("x.md")], t)).toEqual([
        `${doc("x.md")}:1: common/nothing.md: ${doc("common/nothing.md")} does not exist`,
        `${doc("x.md")}:1: common/calls.md#nothing: ${doc("common/calls.md")} has no heading #nothing`,
      ]);
    });

    it("a page no link reaches is not reached", () => {
      const pages: Record<string, string> = { [INDEX]: "[c](common/calls.md)\n", [doc("common/calls.md")]: "" };
      const seen = reached(INDEX, new Set(Object.keys(pages)), (p) => pages[p] ?? "");
      expect(seen.has(doc("common/calls.md"))).toBe(true);
      expect(seen.has(doc("common/masks.md"))).toBe(false);
    });
  });
});

/** The page of each name's file and of its table: a name the library adds with no page here fails. */
const NAME_PAGES: Record<string, { readonly file?: string; readonly table?: string }> = {
  "mod-shielded commitments": { file: "shielded/commitments-file.md", table: "shielded/read-record.md" },
  "mod-shielded nullifiers": { file: "shielded/nullifier-file.md", table: "shielded/nullifier-record.md" },
  "mod-shielded paths": { file: "shielded/path.md", table: "shielded/path.md" },
  "mod-shielded date-map": { file: "common/date-map.md" },
  "mod-dust spends": { file: "dust/spend-file.md" },
  "mod-dust paths": { file: "dust/commitment-path.md", table: "dust/commitment-path.md" },
  "mod-dust first-coins": { file: "dust/first-coins.md", table: "dust/first-coins.md" },
  "mod-dust first-coins-changes": { file: "dust/first-coins.md" },
  "mod-dust generation-paths": { file: "dust/generation-path.md", table: "dust/generation-path.md" },
  "mod-dust date-map": { file: "common/date-map.md" },
};

/** The other formats: each page holds its marker. */
const FORMAT_PAGES: readonly (readonly [format: string, page: string, marker: string])[] = [
  ["the manifest", "common/manifest.md", "`format`"],
  ["the Dust spend file's index", "dust/spend-file.md", "spends-chunks"],
  ["the refusal body", "common/refusals.md", '{ "code", "message", "latest", "manifest" }'],
  ["the call", "common/calls.md", "requestRange"],
  ["the masks route", "common/masks.md", "/masks/<name>/<table>/<block>"],
  ["the date map", "common/date-map.md", "LEB128"],
  ["the Dust spend chunk", "dust/spend-file.md", SPEND_MAGIC],
  ["the IPIR+SP request", "ipir-sp/request-and-answer.md", "RNQ3"],
  ["the IPIR+SP answer", "ipir-sp/request-and-answer.md", "RNR2"],
  ["the IPIR+SP masks file", "ipir-sp/request-and-answer.md", "RNP3"],
  ["the setup identifier", "ipir-sp/setup-identifier.md", "/umbradb-without-columns-v1/"],
  ["the topic's message", "common/generations-topic.md", `\`${GENERATIONS_TOPIC}\``],
  ["the HTTP exchange format", "common/binary-routes.md", "BODY <n>"],
];

describe("every format has a page the index reaches", () => {
  const seen = reached(INDEX, new Set(ALL), page);

  it("every name of both manifests, its file and its table", () => {
    const names = MANIFEST_NAMES.map((d) => `${d.module} ${d.name}`);
    expect(Object.keys(NAME_PAGES).sort()).toEqual([...names].sort());
    for (const d of MANIFEST_NAMES) {
      const pages = NAME_PAGES[`${d.module} ${d.name}`]!;
      for (const [part, p] of Object.entries(pages)) {
        expect(seen.has(doc(p)), `${d.module} ${d.name} ${part}: ${p}`).toBe(true);
        expect(page(doc(p)), `${p} names ${d.name}`).toMatch(new RegExp(`\`[^\`\\n]*(?<![\\w-])${d.name}(?![\\w-])[^\`\\n]*\``));
      }
      expect(pages.table !== undefined, `${d.module} ${d.name}: a table's page`).toBe(d.tableBytes !== undefined);
    }
  });

  it.each(FORMAT_PAGES.map((f) => [f[0], f[1], f[2]]))("%s: %s", (_format, p, marker) => {
    expect(seen.has(doc(p))).toBe(true);
    expect(page(doc(p))).toContain(marker);
  });

  it("every refusal of the routes, in the refusals' page and what a client does", () => {
    for (const rule of ROUTE_REFUSALS) expect(page(doc("common/refusals.md"))).toContain(`\`${rule.code}\``);
  });
});

describe("one name for each thing", () => {
  const terms = glossary(page(INDEX));
  const outsideGlossary = (p: string): string => (p === INDEX ? page(p).split("\n## Glossary")[0]! : page(p));

  it("the glossary gives each term the words not used for it, and no page uses them", () => {
    expect(terms.length).toBeGreaterThanOrEqual(19);
    for (const { term, notUsed } of terms) expect(notUsed.length, term).toBeGreaterThan(0);
    const hits = ALL.flatMap((p) =>
      terms.flatMap(({ term, notUsed }) => notUsed.flatMap((w) => phraseHits(outsideGlossary(p), w).map((line) => `${p}:${line}: "${w}" (${term})`))),
    );
    expect(hits).toEqual([]);
  });

  it("the topics are spelt as the code serves them", () => {
    const old = ["mod-shielded/generations", "mod-dust/generations", "mod-shielded.generations", "mod-dust.generations"];
    const wrong = ALL.flatMap((p) => old.flatMap((w) => phraseHits(page(p), w)).map((l) => `${p}:${l}`));
    expect(wrong).toEqual([]);
    expect(page(doc("common/generations-topic.md"))).toContain("`shielded.generations`");
  });

  it("every module id a page names is a module of the code", () => {
    const modules = new Set(readdirSync(path.join(ROOT, "src/features")).filter((d) => d.startsWith("mod-")));
    const unknown = ALL.flatMap((p) =>
      proseLines(page(p)).flatMap(({ line, text: t }) =>
        [...t.matchAll(/(?<![\w/-])(mod-(?:shielded|dust)[a-z-]*?)(?=[^a-z-]|$)/g)].map((m) => m[1]!).filter((id) => !modules.has(id)).map((id) => `${p}:${line}: ${id}`),
      ),
    );
    expect(unknown).toEqual([]);
  });

  it("every manifest field a page writes as <name>.<field> is the manifest's", () => {
    const names = new Set(MANIFEST_NAMES.map((d) => d.name));
    const profile = new Set(Object.keys(IPIR_SP_1));
    const parameters = new Set(["nightDustRatio", "generationDecayRate", "dustGracePeriodSeconds"]);
    // A file's name (`profile.ts`, `parameters.json`) is no field.
    const fileName = /^(?:ts|js|json|md|rs|sql|txt|bin)$/;
    const fieldProblems = (p: string, text: string): string[] =>
      proseLines(text).flatMap(({ line, text: t }) =>
        [...t.matchAll(/`([a-z][a-z-]*)\.([A-Za-z]+)`/g)].flatMap(([, owner, field]) => {
          if (fileName.test(field!)) return [];
          const ok = names.has(owner!) ? (NAME_FIELDS as readonly string[]).includes(field!) : owner === "profile" ? profile.has(field!) : owner === "parameters" ? parameters.has(field!) : true;
          return ok ? [] : [`${p}:${line}: ${owner}.${field}`];
        }),
      );
    expect(ALL.flatMap((p) => fieldProblems(p, page(p)))).toEqual([]);
    // Negative controls: a field a name, the profile or the parameters lack is found; a file's name is not.
    expect(fieldProblems("x", "`spends.etg`, `profile.rings`, `parameters.ratio`")).toEqual(["x:1: spends.etg", "x:1: profile.rings", "x:1: parameters.ratio"]);
    expect(fieldProblems("x", "`profile.ts` and `parameters.json`; `spends.etag` and `profile.callRequests`")).toEqual([]);
  });

  it("no page uses the earlier route forms", () => {
    const old = ALL.flatMap((p) => ["/query/read", "/mod-dust/", "/mod-shielded/", "file/nullifiers-next"].flatMap((f) => phraseHits(page(p), f).map((l) => `${p}:${l}: ${f}`)));
    expect(old).toEqual([]);
  });

  it("negative control: a word not used is found, in prose only", () => {
    expect(phraseHits("A batch of requests.\n```\nbatch\n```\n", "batch")).toEqual([1]);
    expect(phraseHits("batched", "batch")).toEqual([]);
  });
});

/**
 * A size a hand-written page gives, with the library's value: the pattern, read in the sentences that match `about`
 * when one is given.
 */
const SIZES: readonly (readonly [what: string, pattern: RegExp, truth: number, about?: RegExp])[] = [
  ["a request at 2,048 rows", /\b(\d[\d,]*) at 2,048 rows\b/g, requestBytes(IPIR_SP_1, 2048)],
  ["a column block's masks", /\b(\d[\d,]*) bytes a block\b|masks are (\d[\d,]*) bytes/g, blockMasksBytes(IPIR_SP_1), /masks/],
  ["a commitments entry", /\b(\d+)(?:-byte entry per| bytes per shielded output| bytes each, in tree order)/g, COMMITMENT_ENTRY_BYTES],
  ["a read record", /^(\d+) bytes, record p for tree position p/g, READ_RECORD_BYTES],
  ["a nullifier entry", /\b(\d+) bytes a nullifier\b|first (\d+) bytes of each (?:shielded )?nullifier/g, NULLIFIER_ENTRY_BYTES],
  ["a nullifier record", /\b(\d+)-byte (?:nullifier )?records?\b|\*\*(\d+) bytes\*\*: bytes 7 to 31/g, NULLIFIER_RECORD.bytes, /ullifier/],
  ["a first-coin record", /first-coin records, (\d+) bytes each/g, FIRST_COIN_RECORD_BYTES],
  ["a first-coins map entry", /(\d+) bytes a first coin/g, FIRST_COIN_MAP_ENTRY_BYTES],
  ["a change-log entry", /entries of the height, (\d+) bytes each|(\d+)-byte records of the change log/g, FIRST_COIN_CHANGE_BYTES],
  ["a group record", /group record is (\d[\d,]*) bytes/g, MANIFEST_NAMES.find((d) => d.name === "paths")!.tableBytes!],
  ["a spend chunk's entries", /chunks of (\d[\d,]*) entries/g, SPEND_CHUNK_ENTRIES],
  ["a spend index entry", /is (\d+) bytes a chunk/g, SPEND_INDEX_ENTRY_BYTES],
  ["the window", /up to the last (\d+)\b|the last (\d+) heights/g, DEFAULT_WINDOW_HEIGHTS],
  ["the requests of a full call", /full call\*{0,2} holds (\d+) requests|one table of (\d+) requests|A full call is (\d+) requests/g, IPIR_SP_1.callRequests],
  ["a group's positions", /groups of (\d+)\b/g, GROUP_SIZE],
];

const number = (s: string): number => Number(s.replace(/,/g, ""));

describe("the sizes the hand-written pages give are the table layer's", () => {
  it.each(SIZES.map((s) => [s[0], s[1], s[2], s[3]] as const))("%s", (_what, pattern, truth, about) => {
    const found = HAND_WRITTEN.flatMap((p) =>
      sentences(page(p))
        .filter(({ text: t }) => about === undefined || about.test(t))
        .flatMap(({ line, text: t }) => [...t.matchAll(pattern)].map((m) => ({ at: `${p}:${line}`, value: number(m.slice(1).find((g) => g !== undefined)!) }))),
    );
    expect(found.length, "the pattern matches at least once").toBeGreaterThan(0);
    expect(found.filter((f) => f.value !== truth)).toEqual([]);
  });

  it("the IPIR+SP sizes table: requests by rows, answers and masks files by columns", () => {
    const shapes = [2048, 4096, 8192, 16384, 32768];
    const row = (label: string): number[] => {
      const line = page(doc("ipir-sp/request-and-answer.md")).split("\n").find((l) => l.startsWith(`| ${label} |`));
      expect(line, label).toBeDefined();
      return line!.split("|").slice(2, -1).map((c) => number(c.trim()));
    };
    expect(row("A request, by rows (bytes)")).toEqual(shapes.map((r) => requestBytes(IPIR_SP_1, r)));
    expect(row("An answer, by columns (bytes)")).toEqual(shapes.map((c) => answerBytes(IPIR_SP_1, c)));
    // The masks file is its blocks' masks after a header of 36 bytes, a magic and the setup identifier, as a request's.
    expect(row("The masks file, by columns (bytes)")).toEqual(shapes.map((c) => 36 + masksBytes(IPIR_SP_1, c)));
  });

  it("negative control: a size off by one is found", () => {
    const [, pattern, truth] = SIZES[0]!;
    const found = [..."A request is 40,229 at 2,048 rows.".matchAll(pattern)].map((m) => number(m[1]!));
    expect(found).toEqual([truth + 1]);
  });
});

/**
 * A worked example or count a hand-written page gives, with the library's values: its page, a pattern over the page's
 * prose with its lines joined, whose groups are the numbers, and the numbers the library gives.
 */
const WORKED: readonly (readonly [page: string, pattern: RegExp, truth: () => readonly number[]])[] = [
  [
    "shielded/read-record.md",
    /a row of a column block of ([\d,]+) columns holds (\d+) records side by side, so a block holds ([\d,]+) records at ([\d,]+) rows/,
    () => {
      const t = tablesOf(shieldedMainnet(), "commitments");
      return [IPIR_SP_1.ring, t.geometry.recordsPerRow, t.recordsPerBlock, t.rows];
    },
  ],
  [
    "shielded/read-record.md",
    /position 30,000\*\*: the match is file bytes \[([\d,]+), ([\d,]+)\)\. Table (\d+), index ([\d,]+), column block (\d+), row ([\d,]+), slot (\d+): columns ([\d,]+) to ([\d,]+)/,
    () => {
      const m = shieldedMainnet();
      const at = placeKey(m, "commitments", 30_000);
      return [...entryRange(m, "commitments", 30_000), at.table, at.index, at.unit, at.row, at.slot, at.firstColumn, at.lastColumn];
    },
  ],
  [
    "shielded/read-record.md",
    /position 49,999,999\*\*: table 49,999,999 mod 3 = (\d+), index ([\d,]+); a block holds ([\d,]+) × (\d+) = ([\d,]+) records, so block (\d+), row ([\d,]+), slot (\d+): columns ([\d,]+) to ([\d,]+) of table (\d+)/,
    () => {
      const m = shielded50Million();
      const t = tablesOf(m, "commitments");
      const at = placeKey(m, "commitments", 49_999_999);
      return [at.table, at.index, t.rows, t.geometry.recordsPerRow, t.recordsPerBlock, at.unit, at.row, at.slot, at.firstColumn, at.lastColumn, at.table];
    },
  ],
  [
    "shielded/nullifier-record.md",
    /record 38,052 is in table (\d+), row (\d+), slot (\d+), columns (\d+) to (\d+)/,
    () => {
      const at = placeKey(shieldedMainnet(), "nullifiers", 38_052);
      return [at.table, at.row, at.slot, at.firstColumn, at.lastColumn];
    },
  ],
  [
    "dust/first-coins.md",
    /(\d+) cells, (\d+) records a row of a column block, P = ([\d,]+) records a block at ([\d,]+) rows/,
    () => {
      const t = tablesOf(dustMainnet(), "first-coins");
      return [t.geometry.cellsPerRecord, t.geometry.recordsPerRow, t.recordsPerBlock, t.rows];
    },
  ],
  [
    "dust/first-coins.md",
    /map index 9,876, one table of ([\d,]+) rows: block (\d+), row (\d+) \(⌊9,876 \/ 64⌋\), slot (\d+) \(9,876 mod 64\), columns (\d+) to (\d+)/,
    () => {
      const m = dustMainnet();
      const at = placeKey(m, "first-coins", 9_876);
      return [tablesOf(m, "first-coins").rows, at.unit, at.row, at.slot, at.firstColumn, at.lastColumn];
    },
  ],
  [
    "shielded/path.md",
    /position 30,000 is group (\d+), row (\d+) of table (\d+), blocks (\d+) and (\d+)/,
    () => {
      const at = pathOf(shieldedMainnet(), "paths", 30_000);
      return [at.group, at.place.row, at.place.table, at.place.firstBlock, at.place.lastBlock];
    },
  ],
  [
    "dust/commitment-path.md",
    /position 700,123 is group ([\d,]+), slot (\d+): row ([\d,]+) of table (\d+), blocks (\d+) and (\d+), its commitment bytes ([\d,]+) to ([\d,]+) of the record/,
    () => {
      const at = pathOf(dustMainnet(), "paths", 700_123);
      return [at.group, at.offset, at.place.row, at.place.table, at.place.firstBlock, at.place.lastBlock, at.leafBytes[0], at.leafBytes[1] - 1];
    },
  ],
  [
    "shielded/commitments-file.md",
    /at most (\d+) MiB \(([\d,]+) entries\) an answer/,
    () => [FILE_READ_BYTES / 2 ** 20, Math.floor(FILE_READ_BYTES / COMMITMENT_ENTRY_BYTES)],
  ],
];

/** The page's prose, its lines joined by single spaces. */
const joined = (text: string): string => proseLines(text).map((l) => l.text.trim()).join(" ").replace(/\s+/g, " ");

/** What is wrong with one worked example in `text`: it is not found, or found more than once, or its numbers differ. */
function workedProblems(text: string, [page, pattern, truth]: (typeof WORKED)[number]): string[] {
  const found = [...joined(text).matchAll(new RegExp(pattern.source, "g"))];
  if (found.length !== 1) return [`${page}: the pattern matches ${found.length} times, not once`];
  const values = found[0]!.slice(1).map(number);
  return values.every((v, i) => v === truth()[i]) ? [] : [`${page}: ${values.join(", ")}, not ${truth().join(", ")}`];
}

describe("the worked examples and counts the hand-written pages give are the library's", () => {
  it.each(WORKED.map((w) => [w[0], w] as const))("%s", (_page, w) => {
    expect(workedProblems(page(doc(w[0])), w)).toEqual([]);
  });

  it("negative controls: each example with its first number one more is found", () => {
    for (const w of WORKED) {
      const text = page(doc(w[0]));
      const at = joined(text).match(w[1])!;
      const first = at[1]!;
      // The page's text with that number, in the matched span only, one more.
      const span = at[0];
      const broken = joined(text).replace(span, span.replace(first, String(number(first) + 1)));
      expect(workedProblems(broken, w), w[0]).not.toEqual([]);
    }
  });
});

/** The statuses of every code a refusal or UmbraDB's own error carries, from the refusals' vectors. */
const STATUS_OF: ReadonlyMap<string, number> = (() => {
  const cases = (JSON.parse(read(`${VECTORS}/calls/refusals.json`)) as { cases: { status: number; body: { code?: string; error?: { code: string } } }[] }).cases;
  return new Map(cases.map((c) => [c.body.code ?? c.body.error!.code, c.status]));
})();

describe("the first contact's statements are the code's", () => {
  /** What the first contact of a text of `reaching-a-server.md` states that the code does not. */
  const problems = (text: string): string[] => {
    const stated = firstContactPage(text);
    const out: string[] = [];
    if (stated.masksBytes !== blockMasksBytes(IPIR_SP_1)) out.push(`the masks are ${stated.masksBytes} bytes, not ${blockMasksBytes(IPIR_SP_1)}`);
    // The Dust era's first block on Preprod, as recorded from the chain.
    const recorded = (JSON.parse(read("test/ledger/fixtures/dust-events/preprod.json")) as { eraFirstHeight: number }).eraFirstHeight;
    if (stated.preprod.eraFirstHeight !== recorded) out.push(`Preprod's Dust era is ${stated.preprod.eraFirstHeight}, not ${recorded}`);
    for (const [n, { status, code }] of stated.steps) {
      const want = code === undefined ? 200 : STATUS_OF.get(code);
      if (status !== want) out.push(`step ${n}: ${status}${code === undefined ? "" : ` ${code}`}, not ${want}`);
    }
    return out;
  };
  const reaching = (): string => page(doc("reaching-a-server.md"));

  it("its masks' length, Preprod's Dust era, and each step's status and code", () => {
    expect(problems(reaching())).toEqual([]);
    expect([...firstContactPage(reaching()).steps.values()].filter((s) => s.code !== undefined).map((s) => s.code)).toEqual(["chain-changed", "chain-changed", "invalid-request"]);
  });

  it("negative controls: each of these numbers, changed on a copy of the page, is found", () => {
    const edited = (from: string, to: string): string => {
      expect(reaching()).toContain(from);
      return reaching().split(from).join(to);
    };
    expect(problems(edited("`200`, 14,848 bytes", "`200`, 14,849 bytes"))).toEqual(["the masks are 14849 bytes, not 14848"]);
    expect(problems(edited("3,348,434", "3,348,435"))).toEqual(["Preprod's Dust era is 3348435, not 3348434"]);
    expect(problems(edited("`410`, the code `chain-changed`", "`409`, the code `chain-changed`"))).toEqual(["step 7: 409 chain-changed, not 410"]);
    expect(problems(edited("`400`, `invalid-request`", "`404`, `invalid-request`"))).toEqual(["step 9: 404 invalid-request, not 400"]);
  });
});

/** Files whose text the nullifier check reads: every page, the vectors' text files and the generators. */
function leftoverFiles(): string[] {
  const vectors = (readdirSync(path.join(ROOT, VECTORS), { recursive: true }) as string[])
    .filter((f) => /\.(json|txt|md|sql|ts)$/.test(f))
    .map((f) => `${VECTORS}/${f}`);
  const scripts = readdirSync(path.join(ROOT, "scripts/private-sync")).map((f) => `scripts/private-sync/${f}`);
  return [...ALL, ...vectors, ...scripts];
}

/** A file's text, the index's without its glossary, which lists the words not used. */
const withoutGlossary = (file: string): string => (file === INDEX ? read(file).split("\n## Glossary")[0]! : read(file));

describe("no leftover of the earlier nullifier design", () => {
  it("no page, vector text or generator holds the second file, a bucket, a short entry or a long record", () => {
    const files = leftoverFiles();
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((f) => nullifierLeftovers(f, withoutGlossary(f)))).toEqual([]);
  });

  it("negative controls: each is found; the 36-byte commitments entry and request header are not", () => {
    expect(nullifierLeftovers("x", "Read `file/nullifiers-next` too.")).toEqual(["x:1: nullifiers-next"]);
    expect(nullifierLeftovers("x", "Nullifiers go to buckets.")).toEqual(["x:1: a bucket"]);
    expect(nullifierLeftovers("x", "`nullifiers` holds 4 bytes a nullifier.")).toEqual(["x:1: a nullifier entry of 3 or 4 bytes"]);
    expect(nullifierLeftovers("x", "A nullifier's record is 40 bytes.")).toEqual(["x:1: a nullifier record of 36 or 40 bytes"]);
    expect(nullifierLeftovers("x", "A commitments entry is 36 bytes. The request's 36-byte header.")).toEqual([]);
    expect(nullifierLeftovers("x", "2,865 nullifiers (20 KB in the two parts of their file).")).toEqual(["x:1: a nullifier file in two parts"]);
  });
});

/** What a sentence says of decoding that it may not: that decoding authenticates or verifies. */
function decodingClaims(file: string, body: string): string[] {
  // Only a phrase that denies it, "is not authenticated", "not verified by", "unauthenticated", lets a sentence about
  // decoding name authentication: a "no" or "nothing" elsewhere in the sentence does not.
  const denied = /\b(?:not|never)\s+(?:[\w-]+\s+){0,2}?(?:authenticat\w*|verif\w*)\b|\bun\w*authenticated\b/i;
  return sentences(body)
    .filter(({ text: s }) => /decod/i.test(s) && /\b(authenticat\w*|verif\w*)\b/i.test(s) && !denied.test(s))
    .map(({ line }) => `${file}:${line}`);
}

describe("decoding and authentication", () => {
  it("a paragraph that cites 2^-128 names the recorded tables", () => {
    const wrong = ALL.flatMap((p) => sentences(page(p)).filter((s) => s.text.includes("2^-128") && !/recorded/.test(s.text)).map((s) => `${p}:${s.line}`));
    expect(wrong).toEqual([]);
  });

  it("no page says a decoded answer or record is authenticated or verified by its decoding", () => {
    expect(ALL.flatMap((p) => decodingClaims(p, page(p)))).toEqual([]);
    expect(decodingClaims("x", "A decoded record is authenticated by its decoding.")).toEqual(["x:1"]);
    expect(decodingClaims("x", "A decoded record is not authenticated by its decoding.")).toEqual([]);
    // Negative control on a copy of a page: a claim with a "no" elsewhere in its sentence is found.
    const claim = "Decoding an IPIR+SP answer verifies it, so no further check of the cells is needed.";
    const copy = `${page(doc("what-is-authenticated.md"))}\n${claim}\n`;
    expect(decodingClaims("x", copy)).toEqual([`x:${copy.split("\n").length - 1}`]);
  });

  it("every record and file entry of the manifests has its row in what-is-authenticated.md, whose links resolve", () => {
    const body = page(doc("what-is-authenticated.md"));
    const marked = new Set(
      body
        .split("\n")
        .filter((l) => l.startsWith("| `mod-"))
        .flatMap((l) => [...l.split(" | ")[0]!.matchAll(/`(mod-[a-z]+)` `([a-z-]+)` \((file|table)\)/g)].map((m) => `${m[1]} ${m[2]} ${m[3]}`)),
    );
    const expected = MANIFEST_NAMES.flatMap((d) => [`${d.module} ${d.name} file`, ...(d.tableBytes === undefined ? [] : [`${d.module} ${d.name} table`])]);
    expect([...marked].sort()).toEqual([...expected].sort());
    for (const row of ["The manifest and its roots", "Masks"]) expect(body).toContain(`| ${row} |`);
    expect(linkProblems([doc("what-is-authenticated.md")], page)).toEqual([]);
    expect(pageLinks(doc("what-is-authenticated.md")).length).toBeGreaterThan(30);
  });
});

/** What a client page says of the server's admission of calls, which only the server's pages may. */
function networkWords(file: string, body: string): string[] {
  // Busy, queues, gates and answers in flight; a rate ("at most … a second", "calls a second", a rate limit); a wait
  // or a retry in seconds. The refusals' `Retry-After` is the routes' own, and a line that gives it is not counted; nor
  // are the codes `server-busy` and `height-busy`.
  const words =
    /\bbusy\b|\bqueue[ds]?\b|\bgates?\b|\bin flight\b|\bat most\b[^.]*?\b(?:a|per) second\b|\b(?:requests?|calls?) (?:a|per) second\b|\brate[- ]limit\w*|\bwait\w*\s+(?:[\w`-]+\s+){0,3}?seconds?\b|\bretr(?:y|ies|ied|ying)\b(?!-After)[^.]*?\bseconds?\b/i;
  return proseLines(body)
    .filter(({ text: t }) => words.test(t.replaceAll(/\b(?:server|height)-busy\b/g, "")) && !t.includes("Retry-After"))
    .map(({ line }) => `${file}:${line}`);
}

describe("network rules", () => {
  const rules = JSON.parse(read(`${VECTORS}/calls/refusals.json`)) as { cases: { status: number; headers: Record<string, string>; body: { code: string } | { error: { code: string } } }[] };
  const statusOf = new Map(rules.cases.filter((c) => "code" in c.body).map((c) => [(c.body as { code: string }).code, c.status]));
  const withRetry = new Set(rules.cases.filter((c) => "retry-after" in c.headers).map((c) => c.status));

  it("outside the server's pages, no page mentions busy, a queue, a gate or answers in flight", () => {
    expect(CLIENT.flatMap((p) => networkWords(p, page(p)))).toEqual([]);
    expect(networkWords("x", "A call is refused as busy.")).toEqual(["x:1"]);
    expect(networkWords("x", "A call is refused `503 height-busy`, or `503 server-busy`.")).toEqual([]);
    // Negative controls on copies of pages: a rate and a retry after a delay, each found.
    for (const [p, line] of [
      ["reaching-a-server.md", "A server admits at most 4 calls a second from one address."],
      ["shielded/path.md", "A wallet refused retries after 30 seconds, the delay the server asks for."],
    ] as const) {
      const copy = `${page(doc(p))}\n${line}\n`;
      expect(networkWords("x", copy), p).toEqual([`x:${copy.split("\n").length - 1}`]);
    }
  });

  it("no page says a route answers the add-on's busy as a failure of the server: it is refused 503 server-busy", () => {
    const files = [...ALL, "docs/operator-guide.md"];
    expect(files.flatMap((f) => busyAnswers(f, read(f)))).toEqual([]);
    expect(busyAnswers("x", "A call refused as busy reaches the client as 500.")).toEqual(["x:1"]);
    expect(busyAnswers("x", "Above the bound of answers in flight a call gets `internal-error`.")).toEqual(["x:1"]);
    expect(busyAnswers("x", "A call refused as busy is answered `503 server-busy` with Retry-After.")).toEqual([]);
  });

  /**
   * Where a text gives a refusal's or UmbraDB's own error's code with a status that is not its own: `410 height-gone`,
   * `` `410` with the code `chain-changed` ``, `` `410`, the code `chain-changed` `` and `` `400`, `invalid-request` ``.
   */
  const wrongStatuses = (file: string, body: string): string[] =>
    sentences(body).flatMap(({ line, text: t }) =>
      [...t.matchAll(/\b(\d{3})`?(?: with the code|, the code|,)?\s+`?(not-ready|chain-changed|era-changed|height-gone|height-ahead|server-busy|height-busy|bad-call|invalid-request)\b/g)]
        .filter((m) => STATUS_OF.get(m[2]!) !== Number(m[1]))
        .map((m) => `${file}:${line}: ${m[1]} ${m[2]}`),
    );

  it("every status a client page gives with a refusal's code is the routes'", () => {
    expect([...statusOf.keys()].sort()).toEqual(ROUTE_REFUSALS.filter((r) => r.body).map((r) => r.code).sort());
    const pages = CLIENT.filter((p) => p !== doc("common/parameters.md"));
    expect(pages.flatMap((p) => wrongStatuses(p, page(p)))).toEqual([]);
    // Negative controls: a status before its code, and with "with the code" or a comma between, each found.
    const reaching = page(doc("reaching-a-server.md"));
    expect(reaching).toContain("answers `410` with the code `chain-changed`");
    expect(wrongStatuses("x", reaching.replace("answers `410` with the code `chain-changed`", "answers `409` with the code `chain-changed`"))).toHaveLength(1);
    expect(wrongStatuses("x", "A call is refused `409 height-gone`.")).toEqual(["x:1: 409 height-gone"]);
    expect(wrongStatuses("x", "Without it: `404`, `invalid-request`.")).toEqual(["x:1: 404 invalid-request"]);
  });

  it("no page has a wallet fetch masks with a tag: the masks route has none, and answers If-Match naming one with 412", () => {
    expect(ALL.flatMap((p) => masksWithTag(p, page(p)))).toEqual([]);
    // Negative controls: the sentence and the code comment a page held, each found; the refusal's row and "no" are not.
    expect(masksWithTag("x", "Decode with the masks of that height: fetch the masks with the\n  manifest's `etag` and pair them.")).toEqual(["x:1"]);
    expect(masksWithTag("x", "```ts\n// Its masks fetched with that\n// manifest's etag.\n```")).toEqual(["x:2"]);
    expect(masksWithTag("x", "| 412 | `precondition-failed` | The masks route with an `If-Match` naming a tag |")).toEqual([]);
    expect(masksWithTag("x", "Fetch each block's masks at the height, with no `If-Match`.")).toEqual([]);
    expect(masksWithTag("x", "The file's byte ranges with `If-Match`, and the masks of the changed blocks.")).toEqual([]);
  });

  it("a client page gives Retry-After only with a refusal that carries it", () => {
    expect([...withRetry].sort()).toEqual([409, 503]);
    const wrong = CLIENT.flatMap((p) =>
      proseLines(page(p))
        .filter(({ text: t }) => t.includes("Retry-After") && !/\b(409|503)\b|not-ready|height-ahead|server-busy|height-busy/.test(t))
        .map(({ line }) => `${p}:${line}`),
    );
    expect(wrong).toEqual([]);
  });
});

describe("no invented address", () => {
  const reaching = page(doc("reaching-a-server.md"));

  it("no page gives a server's address: no official server is run, and the page on reaching one says so", () => {
    const lines = ALL.flatMap((p) => proseLines(page(p)).filter((l) => l.text.startsWith("**Address:**")).map((l) => `${p}:${l.line}`));
    expect(lines).toEqual([]);
    expect(anchors(reaching).has("no-official-server")).toBe(true);
    // Every URL of the pages is a public repository's.
    const urls = ALL.flatMap((p) => [...page(p).matchAll(/https?:\/\/[^\s)`>"']+/g)].map((m) => ({ p, url: m[0] })));
    expect(urls.filter(({ url }) => !url.startsWith("https://github.com/") && !url.includes("<"))).toEqual([]);
  });

  it("the page's Preprod genesis is UmbraDB's, and the recorded tape's when it is at hand", () => {
    const genesis = /^\*\*Preprod genesis:\*\* `([0-9a-f]{64})`$/m.exec(reaching)?.[1];
    expect(genesis).toBeDefined();
    const networks = JSON.parse(read("src/ledger/networks.json")) as unknown;
    expect(JSON.stringify(networks)).toContain(`0x${genesis}`);
    const tapes = process.env.UMBRADB_TAPES;
    if (tapes !== undefined) {
      const tape = readFileSync(path.join(tapes, "preprod-0-10000.tape.jsonl"), "utf8").split("\n");
      const block0 = tape.map((l) => (l === "" ? null : (JSON.parse(l) as { method?: string; params?: unknown[]; result?: unknown }))).find((r) => r?.method === "chain_getBlockHash" && r.params?.[0] === 0);
      expect(block0?.result).toBe(`0x${genesis}`);
    }
  });
});

describe("one section says that a match is a candidate, and each prefix file's page links to it", () => {
  it.each(["shielded/commitments-file.md", "shielded/scan.md", "shielded/nullifier-file.md", "dust/spend-file.md", "dust/first-coins.md"])("%s", (p) => {
    expect(anchors(page(doc("common/manifest.md"))).has("every-match-is-a-candidate")).toBe(true);
    expect(pageLinks(doc(p)).some((l) => l.file === doc("common/manifest.md") && l.anchor === "every-match-is-a-candidate")).toBe(true);
  });
});

/**
 * Phrases that tell a wallet to call because of what it found or of when it spends: a read made again, once more, a
 * retry, a read at once, a read just or right before. A client page may use one only in a sentence that forbids it (a
 * "not", "never", "no" or "nothing" in the sentence); in a sentence that gives it as one of the wallet's options
 * together with what it shows the server (`OPTION_SHOWN`), when the sentence names no failure (`AFTER_FAILURE`): a call
 * made because a check failed is never an option; or where it is listed below with its page, line and why it is not
 * such a call.
 */
const CALL_PHRASES: readonly (readonly [phrase: string, pattern: RegExp])[] = [
  ["read again", /\bread(?:s|ing)?\s+(?:[\w`'’-]+\s+){0,3}?again\b/i],
  ["once more", /\bonce more\b/i],
  ["retry", /\bretr(?:y|ies|ied|ying)\b(?!-After)/i],
  ["at once", /\bat once\b/i],
  ["just before", /\bjust before\b/i],
  ["right before", /\bright before\b/i],
];

/** A sentence that says what a way of reading shows the server: an option given with what it shows. */
const OPTION_SHOWN = /\b(?:shows?|tells?)\s+the server\b|\bthe server (?:sees|learns)\b/i;

/** A sentence about a failure: a call it gives is one made because a check failed, which no page offers. */
const AFTER_FAILURE = /\bfail(?:s|ed|ing|ure)?\b|\brefus(?:e|es|ed)\b|\bwrong\b/i;

/** The sentences that use a phrase of `CALL_PHRASES` and are not such a call, by page and line, with why. */
const CALL_PHRASE_EXEMPT: readonly (readonly [page: string, line: number, why: string])[] = [
  ["README.md", 184, "at once: the requests of one call, together"],
  ["common/binary-routes.md", 66, "at once: one answer's bytes"],
  ["common/generations.md", 83, "the latest manifest read again after an interruption: a public route"],
  ["common/manifest.md", 103, "a block's masks read again by `changed`: the same list for every wallet with that copy"],
  ["common/manifest.md", 199, "the nullifier table's masks downloaded again at the next read's own height"],
  ["common/manifest.md", 238, "the halves of a group read again by a returning wallet: the same list for every wallet with that copy"],
  ["common/manifest.md", 239, "group roots of a changed unit read again: the same list for every wallet with that copy"],
  ["common/manifest.md", 283, "the vectors of what a returning wallet reads again"],
  ["common/merkle-path.md", 116, "a group's record read again must equal the one held: a check of what a read gave"],
  ["common/public-files.md", 154, "a public file read whole again when its etag differs: a public route, the same for every wallet"],
  ["dust/commitment-path.md", 134, "at once: the chains a call holds together"],
  ["dust/first-coins.md", 154, "a candidate read again only inside the next sync's own calls"],
  ["dust/first-coins.md", 160, "the generation group the next sync reads, as every sync does"],
  ["dust/spend-file.md", 110, "the spend file's last chunk read again whole: a public file"],
  ["ipir-sp/wasm-client.md", 160, "says what a retry shows the server"],
  ["shielded/read-record.md", 128, "a position read again only inside the next sync's own calls"],
  ["../../test/private-sync/vectors/README.md", 36, "the vectors of what a returning wallet reads again"],
  ["../../test/private-sync/vectors/README.md", 52, "the vectors of a refresh's reads"],
];

/** Where a client page uses a phrase of `CALL_PHRASES` outside a sentence that forbids it, as `page:line: phrase`. */
function callPhrases(file: string, body: string): string[] {
  const allowed = (t: string): boolean => /\b(?:not|never|no|nothing)\b/i.test(t) || (OPTION_SHOWN.test(t) && !AFTER_FAILURE.test(t));
  return sentences(body).flatMap(({ line, text: t }) =>
    allowed(t) ? [] : CALL_PHRASES.filter(([, pattern]) => pattern.test(t)).map(([phrase]) => `${file}:${line}: ${phrase}`),
  );
}

describe("a wallet's calls do not follow what it found", () => {
  const exempt = new Set(CALL_PHRASE_EXEMPT.map(([p, line]) => `${doc(p).replace("docs/private-sync/../../", "")}:${line}`));
  const hits = (): string[] => CLIENT.flatMap((p) => callPhrases(p, page(p)));

  it("no client page tells a wallet to read again, once more, at once, just or right before, or to retry, but as an option with what it shows or where it is listed", () => {
    expect(hits().filter((h) => !exempt.has(h.split(": ")[0]!))).toEqual([]);
  });

  it("every exemption is still used, so a line that moved is listed again where it now is", () => {
    const used = new Set(hits().map((h) => h.split(": ")[0]!));
    expect([...exempt].filter((e) => !used.has(e))).toEqual([]);
  });

  it("negative controls on copies of pages: a read again at once after a failed check, and one in another call, each found", () => {
    const first = page(doc("dust/first-coins.md"));
    const from = "the candidate is dropped at this sync, and no read is made for it";
    expect(first).toContain(from);
    const broken = first.replace(from, "the wallet reads the candidate again at once, in a call of its own");
    expect(callPhrases("x", broken).length).toBeGreaterThan(callPhrases("x", first).length);
    expect(callPhrases("x", "When none does, the wallet reads that position again, in another call, before it decides.")).toEqual(["x:1: read again"]);
    expect(callPhrases("x", "A wallet reads the latest parameters just before it builds a transaction.")).toEqual(["x:1: just before"]);
    expect(callPhrases("x", "It is not read again at this sync.")).toEqual([]);
  });

  it("an option given with what it shows the server passes; one without it, or one after a failure, is found", () => {
    expect(callPhrases("x", "A read made right before a spend shows the server the spend that follows.")).toEqual([]);
    expect(callPhrases("x", "A wallet may read a match at once: the server sees which height it read.")).toEqual([]);
    expect(callPhrases("x", "A wallet reads the latest parameters right before it builds a transaction.")).toEqual(["x:1: right before"]);
    expect(callPhrases("x", "After a failed check the wallet reads the record again, which shows the server that a check failed.")).toEqual(["x:1: read again"]);
    // A copy of a page whose option loses what it shows.
    const parameters = page(doc("common/parameters.md"));
    const shown = ", and shows\n  the server, by its time, that a transaction follows from that connection.";
    expect(parameters).toContain(shown);
    expect(callPhrases("x", parameters.replace(shown, ".")).length).toBeGreaterThan(callPhrases("x", parameters).length);
  });
});

describe("the index's list of generated pages", () => {
  it("says how many pages are generated, in the index and in the common folder's page", () => {
    const words = ["no", "one", "two", "three", "four", "five", "six", "seven"];
    expect(page(INDEX)).toMatch(new RegExp(`\\b${words[GENERATED.length]} pages are written`, "i"));
    expect(page(doc("common/README.md"))).toMatch(new RegExp(`\\b${words[GENERATED.length]} of\\s+them are written`, "i"));
  });

  it("names each generator, and each exists", () => {
    const index = page(INDEX);
    for (const script of ["manifest-document.ts", "table-layout-document.ts", "calls-documents.ts", "vectors-bundle.ts"]) {
      expect(index).toContain(`scripts/private-sync/${script}`);
      expect(readdirSync(path.join(ROOT, "scripts/private-sync"))).toContain(script);
    }
    for (const generated of GENERATED) expect(index).toContain(`(${generated.slice(DOCS.length + 1)})`);
  });
});
