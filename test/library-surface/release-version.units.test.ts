import { describe, expect, it } from "vitest";
import {
  BUILD_FILE, changelogProblems, NOTICE_HEADING, NOTICE_VERSION, OWN_VERSION_RULE, scanDeclarations, type SourceText,
  stringConstants, versionLiteralProblems,
} from "./release-version.js";

/**
 * `./release-version.ts`'s scan on small sources — the version forms a declaration may not use (a name, an import of
 * the build's version, a template, a call), constants given twice, objects that are no declaration, the version
 * constant's own declaration — and `changelogProblems`' section and notice bounds.
 */

const FILE = "src/backbone/core-x/core-x.ts";
const at = (text: string, file = FILE): SourceText => ({ file, text });
const scan = (text: string, file = FILE) => scanDeclarations(at(text, file), stringConstants([at(text, file)])).problems;
const rule = OWN_VERSION_RULE;
const BODY = 'export const X = defineModule({ id: "core-x", version: "1.0.0" });';

describe("release-version.ts's scan, form by form", () => {
  it("takes a declaration's own string, and refuses the build's version under any name", () => {
    expect(scan(BODY)).toEqual([]);
    const built = BODY.replace('"1.0.0"', "UMBRADB_VERSION");
    expect(scan(`import { UMBRADB_VERSION } from "../../config/build.js";\n${built}`)).toEqual([
      `${FILE}:2: core-x declares version UMBRADB_VERSION, ${rule}`,
    ]);
    expect(scan(`import { UMBRADB_VERSION as V } from "../../config/build.js";\n${built.replace("UMBRADB_VERSION", "V")}`))
      .toEqual([`${FILE}:2: core-x declares version V, ${rule}`]);
    expect(scan(`const VERSION = "1.0.0";\n${BODY.replace('"1.0.0"', "VERSION")}`)).toEqual([
      `${FILE}:2: core-x declares version VERSION, ${rule}`,
    ]);
    expect(scan(BODY.replace('"1.0.0"', "`1.0.0`"))).toEqual([`${FILE}:1: core-x declares version \`1.0.0\`, ${rule}`]);
    expect(scan(BODY.replace('"1.0.0"', 'String("1.0.0")'))).toEqual([
      `${FILE}:1: core-x declares version String("1.0.0"), ${rule}`,
    ]);
    expect(scan(BODY.replace('version: "1.0.0"', "version"))).toEqual([`${FILE}:1: core-x declares version version, ${rule}`]);
    expect(scan(BODY.replace(', version: "1.0.0"', ""))).toEqual([`${FILE}:1: core-x declares no version, ${rule}`]);
  });

  it("keeps a spread declaration's version, and checks one it sets", () => {
    const spread = (own: string) => `export const P = defineModule({ ...CORE_X, ${own}requires: ["blocks"] });`;
    expect(scan(spread(""))).toEqual([]);
    expect(scan(spread('version: "1.1.0", '))).toEqual([]);
    expect(scan(spread("version: UMBRADB_VERSION, "))).toEqual([
      `${FILE}:1: a module declaration declares version UMBRADB_VERSION, ${rule}`,
    ]);
  });

  it("reads string constants by name at any depth, a name given two values as null, and nothing else", () => {
    const constants = stringConstants([
      at('const A = "a";\nfunction f() {\n  const B = `b`;\n  const { C } = o;\n  let D;\n  const E = 1;\n}'),
      at('const A = "a";\nconst F = "f";\nconst F2 = F;', "src/y.ts"),
      at('const F = "g";', "src/z.ts"),
    ]);
    expect(Object.fromEntries(constants)).toEqual({ A: "a", B: "b", F: null });
    // A property, a parameter's default and a class field are no constants.
    const others = 'const o = { P: "p" };\nfunction g(Q = "q") {}\nclass K {\n  R = "r";\n}\nconst { S = "s" } = o;';
    expect(Object.fromEntries(stringConstants([at(others)]))).toEqual({});
  });

  it("finds a declaration given to defineModule or with its own id and startsMidChain, and reads its id through a constant", () => {
    const head = 'const ID = "core-x";\n';
    const refused = [`${FILE}:2: core-x declares version V, ${rule}`];
    expect(scan(`${head}export const X = defineModule({ id: ID, version: V });`)).toEqual(refused);
    expect(scan(`${head}export const X = { id: ID, version: V, startsMidChain: true };`)).toEqual(refused);
    // Not a declaration: no startsMidChain, another function, or defineModule's second argument.
    expect(scan(`${head}export const X = { id: ID, version: V };`)).toEqual([]);
    expect(scan(`${head}export const X = other({ id: ID, version: V });`)).toEqual([]);
    expect(scan(`${head}export const X = defineModule(base, { id: ID, version: V });`)).toEqual([]);
    expect(scan(`${head}export const X = { id: idOf(), version: V, startsMidChain: true };`)).toEqual([]);
  });

  it("counts build.ts's constant once, only as its own UMBRADB_VERSION's initial value", () => {
    expect(versionLiteralProblems([at('export const OTHER = "0.20.0";', BUILD_FILE)], "0.20.0")).toEqual([
      `${BUILD_FILE}:1: writes the build's version "0.20.0"`,
      `${BUILD_FILE}'s UMBRADB_VERSION is [], not package.json's "0.20.0" once`,
    ]);
    expect(versionLiteralProblems([at('export const UMBRADB_VERSION = "0.20.0";', "src/config/other.ts")], "0.20.0"))
      .toEqual([
        `src/config/other.ts:1: writes the build's version "0.20.0"`,
        `${BUILD_FILE}'s UMBRADB_VERSION is [], not package.json's "0.20.0" once`,
      ]);
    expect(versionLiteralProblems([at('let UMBRADB_VERSION;\nUMBRADB_VERSION = "0.20.0";', BUILD_FILE)], "0.20.0"))
      .toEqual([
        `${BUILD_FILE}:2: writes the build's version "0.20.0"`,
        `${BUILD_FILE}'s UMBRADB_VERSION is [], not package.json's "0.20.0" once`,
      ]);
    expect(versionLiteralProblems([at('export const UMBRADB_VERSION = "0.20.0", B = "0.20.0";', BUILD_FILE)], "0.20.0"))
      .toEqual([`${BUILD_FILE}:1: writes the build's version "0.20.0"`]);
    const twice = at('export const UMBRADB_VERSION = "0.20.0";\nfunction f() {\n  const UMBRADB_VERSION = "0.20.0";\n}', BUILD_FILE);
    expect(versionLiteralProblems([twice], "0.20.0")).toEqual([
      `${BUILD_FILE}'s UMBRADB_VERSION is ["0.20.0","0.20.0"], not package.json's "0.20.0" once`,
    ]);
  });
});

describe("changelogProblems' bounds", () => {
  const LINE = "UmbraDB 0.10.0 is a new architecture: nothing of 0.9.5's API or databases is carried over.";
  const problems = (text: string) => changelogProblems(text, NOTICE_VERSION, ["PgTemporalKV"]);

  it("takes the section as the first one with its heading at a line's start, up to the next level-2 heading", () => {
    // The version's section first in the file, and last: no heading after it.
    expect(problems(`## [0.10.0]\n${NOTICE_HEADING}\n${LINE}`)).toEqual([]);
    expect(problems(`# Changelog\n\n## [0.10.0]\n\n${NOTICE_HEADING}\n\n${LINE}\n\n- \`PgTemporalKV\``)).toEqual([
      "the 0.10.0 notice is 2 lines, not one (A4)",
      "the 0.10.0 notice is a list, not one line (A4)",
      "the 0.10.0 section names 0.9.5's export `PgTemporalKV`: no per-export list (A4)",
    ]);
    // An older section after it holds its own names.
    expect(problems(`## [0.10.0]\n${NOTICE_HEADING}\n${LINE}\n## [0.9.5]\n- \`PgTemporalKV\``)).toEqual([]);
    // The heading's text inside a line is no heading.
    expect(problems(`text ## [0.10.0]\n${NOTICE_HEADING}\n${LINE}`)).toEqual([
      "CHANGELOG.md has no 0.10.0 section (## [0.10.0] …; A4)",
    ]);
  });

  it("opens the notice at its first line, blank lines aside, and ends it at the next level-3 heading", () => {
    expect(problems(`## [0.10.0]\n${NOTICE_HEADING}\n${LINE}\n### Added\n- more\n- lines`)).toEqual([]);
    expect(problems(`## [0.10.0]\n  \n${NOTICE_HEADING}\n${LINE}`)).toEqual([]);
    expect(problems(`## [0.10.0]\n ${NOTICE_HEADING}\n${LINE}`)).toEqual([
      `CHANGELOG.md's 0.10.0 section does not open with "${NOTICE_HEADING}" (A4, LS-4)`,
    ]);
    expect(problems(`## [0.10.0]\n${NOTICE_HEADING}\n   \n${LINE}\n  `)).toEqual([]);
  });

  it("reads a list item by its marker after spaces only, and the length up to 120 characters inclusive", () => {
    const one = (line: string) => problems(`## [0.10.0]\n${NOTICE_HEADING}\n${line}`);
    expect(one(`  * ${LINE}`)).toEqual(["the 0.10.0 notice is a list, not one line (A4)"]);
    expect(one(`12) ${LINE}`)).toEqual(["the 0.10.0 notice is a list, not one line (A4)"]);
    expect(one(`1. ${LINE}`)).toEqual(["the 0.10.0 notice is a list, not one line (A4)"]);
    expect(one(`x- ${LINE}`)).toEqual([]);
    expect(one(`1x ${LINE}`)).toEqual([]);
    expect(one(`1.${LINE}`)).toEqual([]);
    const padded = (length: number) => `${LINE}${" ".repeat(length - LINE.length - 1)}.`;
    expect(one(padded(120))).toEqual([]);
    expect(one(padded(121))).toEqual(["the 0.10.0 notice is longer than 120 characters (A4)"]);
  });

  it("reads the notice's terms within its lines, not across them", () => {
    const text = `## [0.10.0]\n${NOTICE_HEADING}\nUmbraDB 0.10.0 is a new\narchitecture: nothing of 0.9.5's API or databases.`;
    expect(problems(text)).toEqual(["the 0.10.0 notice is 2 lines, not one (A4)"]);
  });

  it("finds a name across lines of the section only as written in backticks", () => {
    expect(problems(`## [0.10.0]\n${NOTICE_HEADING}\n${LINE}\n### Removed\n\`PgTemporal\nKV\``)).toEqual([]);
    const text = `## [0.10.0]\n${NOTICE_HEADING}\n${LINE}\n### Removed\nThe \`PgTemporalKV\`\nPgTemporalKV`;
    expect(problems(text)).toEqual(["the 0.10.0 section names 0.9.5's export `PgTemporalKV`: no per-export list (A4)"]);
    expect(problems(`## [0.10.0]\n${NOTICE_HEADING}\n${LINE}\n### Removed\n\`Pg\`\n\`TemporalKV\``)).toEqual([]);
  });
});
