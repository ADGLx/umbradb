import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BOUNDARIES, citationProblems, citations, COMMIT_POLICY, commitPolicyProblems, headingProblems, knownGapProblems,
  lineCountOf, lineLengthProblems, LINKING_DOCUMENTS, OWNER_AREAS, retiredPartProblems, THREAT_MODEL,
  threatModelLinkProblems,
} from "./threat-model.js";

/**
 * `docs/THREAT_MODEL.md` describes 0.10.0 — no 0.9.5 part named, its nine boundaries and the owner's two areas
 * each a heading, its known gaps a section, every `path:line` it cites naming a file of the tree with
 * at least that many lines, the commit policy a section of it — and `README.md` links it. The checks are
 * `./threat-model.ts`'s, on the tree as git lists it (tracked and untracked files that exist, ignored ones left out).
 * Committed negative controls below: a missing area, a cited line past a file's end, a 0.9.5 term, a missing link and a
 * missing commit policy each fail.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string): string => readFileSync(path.join(ROOT, file), "utf8");

/** The repository's files as git sees them in the working tree: tracked ones that still exist, and untracked ones. */
function treeFiles(): string[] {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((file) => {
    if (file === "") return false;
    try {
      return statSync(path.join(ROOT, file)).isFile();
    } catch {
      return false; // tracked, but deleted in the working tree
    }
  });
}

const tree = new Set(treeFiles());
const lineCount = (file: string): number | null => (tree.has(file) ? lineCountOf(read(file)) : null);
/** The model's text, empty when it is not in the tree (every check below then fails, naming what is missing). */
const model = tree.has(THREAT_MODEL) ? read(THREAT_MODEL) : "";
const linking = (): { file: string; text: string }[] => LINKING_DOCUMENTS.map((file) => ({ file, text: read(file) }));

describe("docs/THREAT_MODEL.md describes 0.10.0, holds the commit policy, README.md links it", () => {
  it("is in the tree", () => {
    expect(tree.has(THREAT_MODEL)).toBe(true);
  });

  it("names no 0.9.5 part: the checkpoint store, the chunk pool, the wallet envelope, TemporalKV", () => {
    expect(model).not.toBe("");
    expect(retiredPartProblems(model)).toEqual([]);
  });

  it("covers its nine boundaries and the owner's two areas, each a heading of its own", () => {
    expect(BOUNDARIES).toHaveLength(9);
    expect(OWNER_AREAS).toHaveLength(2);
    expect(headingProblems(model)).toEqual([]);
  });

  it("has its known gaps section", () => {
    expect(knownGapProblems(model)).toEqual([]);
  });

  it("each path:line it cites names a file of the tree with at least that many lines", () => {
    expect(citations(model).length).toBeGreaterThanOrEqual(30);
    expect(citationProblems(model, lineCount)).toEqual([]);
  });

  it("README.md links it", () => {
    expect(threatModelLinkProblems(linking())).toEqual([]);
  });

  it("holds the commit policy, as a section of its own", () => {
    expect(commitPolicyProblems(model)).toEqual([]);
  });

  it("keeps its lines to 120 columns", () => {
    expect(lineLengthProblems(model)).toEqual([]);
  });

  describe("negative controls", () => {
    it("the real model fails without one of the owner's areas, or with a boundary twice", () => {
      const area = OWNER_AREAS[1] ?? "";
      expect(headingProblems(model.replace(`\n## ${area}\n`, `\n## Reads\n`))).toEqual([
        `${THREAT_MODEL} lacks the owner's area "${area}" (heading "## ${area}") (A178)`,
      ]);
      const boundary = `### 4. ${BOUNDARIES[3] ?? ""}`;
      expect(headingProblems(`${model}\n${boundary}\n`)).toEqual([
        `${THREAT_MODEL} has the heading "${boundary}" 2 times (A178)`,
      ]);
      expect(headingProblems("")).toHaveLength(12);
    });

    it("the real model fails with a cited line past a file's end, or a file not in the tree", () => {
      const lines = lineCount("src/backup/backup.ts") ?? 0;
      expect(lines).toBeGreaterThan(100);
      const past = `${model}\nSee \`src/backup/backup.ts:${lines + 1}\` and \`src/backup/gone.ts:1\`.\n`;
      const end = past.split("\n").length - 2; // the line before the added one
      expect(citationProblems(past, lineCount)).toEqual([
        `${THREAT_MODEL}:${end + 1}: cites src/backup/backup.ts:${lines + 1}, and src/backup/backup.ts has ${lines} ` +
          "lines (A178)",
        `${THREAT_MODEL}:${end + 1}: cites src/backup/gone.ts:1, and src/backup/gone.ts is not a file of the tree ` +
          "(A178)",
      ]);
      expect(citationProblems(`\`src/backup/backup.ts:${lines}\``, lineCount)).toEqual([]);
    });

    it("the real model fails with a 0.9.5 term", () => {
      const terms = `${model}\nThe chunk pool and the Checkpoint-Store; \`PgTemporalKV\`; wallet envelopes.\n`;
      const end = terms.split("\n").length - 2; // the line before the added one
      expect(retiredPartProblems(terms)).toEqual([
        `${THREAT_MODEL}:${end + 1}: names the checkpoint store, 0.9.5's (A178)`,
        `${THREAT_MODEL}:${end + 1}: names the chunk pool, 0.9.5's (A178)`,
        `${THREAT_MODEL}:${end + 1}: names the wallet envelope, 0.9.5's (A178)`,
        `${THREAT_MODEL}:${end + 1}: names the TemporalKV, 0.9.5's (A178)`,
      ]);
    });

    it("the real README.md fails without its link, or with it in a code span", () => {
      const unlink = (text: string): string => text.replaceAll("](docs/THREAT_MODEL.md", "](SECURITY.md");
      const [readme] = linking();
      expect(threatModelLinkProblems([{ file: "README.md", text: unlink(readme?.text ?? "") }])).toEqual([
        `README.md does not link ${THREAT_MODEL} (A178)`,
      ]);
      const span = "See `[the model](docs/THREAT_MODEL.md)`.\n";
      expect(threatModelLinkProblems([{ file: "README.md", text: span }])).toEqual([
        `README.md does not link ${THREAT_MODEL} (A178)`,
      ]);
      expect(threatModelLinkProblems([{ file: "docs/x.md", text: "[model](THREAT_MODEL.md#gaps)\n" }])).toEqual([]);
    });

    it("the real model fails without its commit policy section, or with the title only in its text", () => {
      const heading = `\n## ${COMMIT_POLICY}\n`;
      expect(model).toContain(heading);
      const problem = [`${THREAT_MODEL} has no "${COMMIT_POLICY}" section (A178)`];
      expect(commitPolicyProblems(model.replace(heading, "\n## Commits\n"))).toEqual(problem);
      const mentioned = `See the ${COMMIT_POLICY.toLowerCase()} below.\n### ${COMMIT_POLICY}\n`;
      expect(commitPolicyProblems(mentioned)).toEqual(problem);
    });

    it("a model without its known gaps section fails", () => {
      expect(knownGapProblems("")).toEqual([`${THREAT_MODEL} has no "Known gaps" section (A178)`]);
      expect(knownGapProblems(model.replace("## Known gaps", "## Gaps"))).toEqual([
        `${THREAT_MODEL} has no "Known gaps" section (A178)`,
      ]);
    });

    it("reads path:line citations, not addresses, URLs or fenced code", () => {
      const text = [
        "`src/a.ts:12`, (`src/b/c.ts:3–9`) and .github/workflows/x.yml:4; `README.md:1-2`.",
        "Admin on `0.0.0.0:8081`, `127.0.0.1:5432`, `localhost:5432`, https://example.org:443/a.md, `a/b:3`.",
        "```",
        "src/fenced.ts:1",
        "```",
      ].join("\n");
      expect(citations(text)).toEqual([
        { at: 1, path: "src/a.ts", line: 12 },
        { at: 1, path: "src/b/c.ts", line: 9 },
        { at: 1, path: ".github/workflows/x.yml", line: 4 },
        { at: 1, path: "README.md", line: 2 },
      ]);
    });

    it("counts lines with and without a final newline, and over-long lines", () => {
      expect([lineCountOf(""), lineCountOf("a"), lineCountOf("a\n"), lineCountOf("a\nb")]).toEqual([0, 1, 1, 2]);
      expect(lineLengthProblems(`${"→".repeat(120)}\n${"x".repeat(121)}`)).toEqual([
        `${THREAT_MODEL}:2: 121 columns, more than 120`,
      ]);
    });
  });
});
