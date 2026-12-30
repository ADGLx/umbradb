import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { commandBuild } from "../../src/cli/build-modules.js";
import { UMBRADB_VERSION } from "../../src/config/build.js";
import {
  BUILD_FILE, changelogProblems, declarationProblems, NOTICE_HEADING, NOTICE_VERSION, OWN_VERSION_RULE, RELEASE_VERSION,
  scanDeclarations, type SourceText, stringConstants, versionLiteralProblems,
} from "./release-version.js";
import { RETIRED_EXPORTS } from "./retirement.js";

/**
 * The release's version, the one breaking-change line in `CHANGELOG.md`'s 0.10.0 section, and every backbone part and
 * core module declaring its own version, never the build's (`UMBRADB_VERSION`), so a release leaves synced databases
 * as they are.
 *
 * The checks are `./release-version.ts`'s, on the tree as it is: the files of `src/` read and parsed (no program, no
 * type checker), the command's build imported for the versions it carries at run time, `package.json`, its lock and
 * `CHANGELOG.md` read as text. Each check has committed negative controls below, the first of them `core-digest`'s
 * declaration as it once was.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string): string => readFileSync(path.join(ROOT, file), "utf8");

/** Every TypeScript source of `src/`, by its path from the root. */
function sources(): SourceText[] {
  return (readdirSync(path.join(ROOT, "src"), { recursive: true }) as string[])
    .map((file) => `src/${file.split(path.sep).join("/")}`)
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"))
    .sort()
    .map((file) => ({ file, text: read(file) }));
}

/** The command's build: its backbone parts and core modules (`src/cli/build-modules.ts`). */
function buildDeclarations(): { readonly id: string; readonly version: string }[] {
  const build = commandBuild();
  return [...build.backbone, ...build.core].map((d) => {
    const { id, version } = d as { id: string; version: string };
    return { id, version };
  });
}

const BUILD_IDS = [
  "core-chain", "core-block-fetch", "core-block-commit", "core-digest", "core-health",
  "core-status", "core-config", "core-chain-events", "core-block-parsed", "core-tx-results", "core-ledger-state",
  "core-contract-states", "core-contract-tx-states", "core-contract-logs", "core-dust-generations",
  "core-dust-spends", "core-ledger-parameters", "core-unshielded", "core-tx-identifiers",
];

const pkg = JSON.parse(read("package.json")) as { version: string };

describe("the release's version, and 0.10.0's one breaking line", () => {
  it(`package.json's version is ${RELEASE_VERSION}, and the lock's own entry and UMBRADB_VERSION are the same`, () => {
    expect(pkg.version).toBe(RELEASE_VERSION);
    type Lock = { version: string; packages: Record<string, { version: string }> };
    const lock = JSON.parse(read("package-lock.json")) as Lock;
    expect([lock.version, lock.packages[""]?.version]).toEqual([RELEASE_VERSION, RELEASE_VERSION]);
    expect(UMBRADB_VERSION).toBe(RELEASE_VERSION);
  });

  it("CHANGELOG.md's 0.10.0 section opens with one breaking line, and names no 0.9.5 export", () => {
    expect(RETIRED_EXPORTS).toHaveLength(73);
    expect(changelogProblems(read("CHANGELOG.md"), NOTICE_VERSION, RETIRED_EXPORTS)).toEqual([]);
  });

  describe("negative controls", () => {
    const names = ["PgTemporalKV", "MergeEntriesFn"];
    const LINE = "UmbraDB 0.10.0 is a new architecture: nothing of 0.9.5's API or databases is carried over.";
    const notice = [NOTICE_HEADING, "", LINE];
    const changelog = (section: readonly string[]) =>
      ["# Changelog", "", "## [Unreleased]", "", "## [0.10.0] - 2026-10-27", "", ...section, "", "### Added", "",
        "- The runner.", "", "## [0.9.5] - 2026-07-25", "", "### Added", "", "- `PgTemporalKV`"].join("\n");

    it("one line passes, whatever an older release names", () => {
      expect(changelogProblems(changelog(notice), NOTICE_VERSION, names)).toEqual([]);
    });

    it("fails without a 0.10.0 section, or with one that does not open with the notice", () => {
      expect(changelogProblems("# Changelog\n\n## [0.9.5] - 2026-07-25\n", NOTICE_VERSION, names)).toEqual([
        "CHANGELOG.md has no 0.10.0 section (## [0.10.0] …; A4)",
      ]);
      const opening = [`CHANGELOG.md's 0.10.0 section does not open with "${NOTICE_HEADING}" (A4, LS-4)`];
      expect(changelogProblems(changelog(["### Added", "", "- the runner", "", ...notice]), NOTICE_VERSION, names))
        .toEqual(opening);
      expect(changelogProblems(changelog(["Released.", "", ...notice]), NOTICE_VERSION, names)).toEqual(opening);
      expect(changelogProblems(changelog([]), NOTICE_VERSION, names)).toEqual(opening);
    });

    it("fails on a notice of two lines, a list, or a line too long", () => {
      const wrapped = [NOTICE_HEADING, "", "UmbraDB 0.10.0 is a new architecture:", "nothing of 0.9.5's API or " +
        "databases is carried over."];
      expect(changelogProblems(changelog(wrapped), NOTICE_VERSION, names)).toEqual([
        "the 0.10.0 notice is 2 lines, not one (A4)",
      ]);
      expect(changelogProblems(changelog([NOTICE_HEADING, "", `- ${LINE}`]), NOTICE_VERSION, names)).toEqual([
        "the 0.10.0 notice is a list, not one line (A4)",
      ]);
      const long = `${LINE} Run it on a new database: nothing reads or converts 0.9.5's tables.`;
      expect(changelogProblems(changelog([NOTICE_HEADING, "", long]), NOTICE_VERSION, names)).toEqual([
        "the 0.10.0 notice is longer than 120 characters (A4)",
      ]);
      expect(changelogProblems(changelog([NOTICE_HEADING]), NOTICE_VERSION, names)).toEqual([
        "the 0.10.0 notice is 0 lines, not one (A4)",
        'the 0.10.0 notice does not say "new architecture" (A4)',
        'the 0.10.0 notice does not say "nothing of 0.9.5" (A4)',
        'the 0.10.0 notice does not say "api" (A4)',
        'the 0.10.0 notice does not say "database" (A4)',
      ]);
    });

    it("fails on a line that does not say it is a new architecture, or that leaves out the API or databases", () => {
      const said = (line: string) => changelogProblems(changelog([NOTICE_HEADING, "", line]), NOTICE_VERSION, names);
      expect(said("UmbraDB 0.10.0: nothing of 0.9.5's API or databases is carried over.")).toEqual([
        'the 0.10.0 notice does not say "new architecture" (A4)',
      ]);
      expect(said("UmbraDB 0.10.0 is a new architecture; 0.9.5's API and databases are kept.")).toEqual([
        'the 0.10.0 notice does not say "nothing of 0.9.5" (A4)',
      ]);
      expect(said("UmbraDB 0.10.0 is a new architecture: nothing of 0.9.5's databases is carried over.")).toEqual([
        'the 0.10.0 notice does not say "api" (A4)',
      ]);
      expect(said("UmbraDB 0.10.0 is a new architecture: nothing of 0.9.5's API is carried over.")).toEqual([
        'the 0.10.0 notice does not say "database" (A4)',
      ]);
    });

    it("fails on a 0.9.5 export named anywhere in the section: no per-export list", () => {
      const listed = [...notice, "", "### Removed", "", "- `PgTemporalKV`, `MergeEntriesFn`."];
      expect(changelogProblems(changelog(listed), NOTICE_VERSION, names)).toEqual([
        "the 0.10.0 section names 0.9.5's export `PgTemporalKV`: no per-export list (A4)",
        "the 0.10.0 section names 0.9.5's export `MergeEntriesFn`: no per-export list (A4)",
      ]);
    });

    it("the real changelog fails with 17.4's notice put back: its statement and a per-export line", () => {
      const real = read("CHANGELOG.md");
      const lines = real.split("\n");
      // The release's own notice: an unreleased section may have breaking changes of its own above it.
      const at = lines.indexOf(NOTICE_HEADING, lines.findIndex((line) => line.startsWith(`## [${NOTICE_VERSION}]`)));
      expect(at).toBeGreaterThan(0);
      const notice174 = [
        ...lines.slice(0, at + 2),
        "UmbraDB 0.10.0 replaces the 0.9.5 PostgreSQL storage library with a standalone Midnight indexer. " +
          "**Every 0.9.5 export",
        "is removed or replaced, and 0.9.5 databases are not migrated:** run 0.10.0 on a new database.",
        "",
        "- **TemporalKV** — `PgTemporalKV`, `TemporalKV`, `VersionedEntry`.",
        ...lines.slice(at + 3),
      ].join("\n");
      expect(changelogProblems(notice174, NOTICE_VERSION, RETIRED_EXPORTS)).toEqual([
        "the 0.10.0 notice is 3 lines, not one (A4)",
        "the 0.10.0 notice is a list, not one line (A4)",
        'the 0.10.0 notice does not say "new architecture" (A4)',
        'the 0.10.0 notice does not say "nothing of 0.9.5" (A4)',
        'the 0.10.0 notice does not say "api" (A4)',
        "the 0.10.0 section names 0.9.5's export `PgTemporalKV`: no per-export list (A4)",
        "the 0.10.0 section names 0.9.5's export `TemporalKV`: no per-export list (A4)",
        "the 0.10.0 section names 0.9.5's export `VersionedEntry`: no per-export list (A4)",
      ]);
    });
  });
});

describe("every backbone part and core module declares its own version, not UMBRADB_VERSION", () => {
  it("the command's build has the parts and modules this test expects", () => {
    expect([...new Set(buildDeclarations().map((d) => d.id))].sort()).toEqual([...BUILD_IDS].sort());
  });

  it("in src/, each declaration's version is a string of its own; all are found", () => {
    expect(declarationProblems(sources(), BUILD_IDS)).toEqual([]);
  });

  it("in src/, only src/config/build.ts writes the release's version, once, as package.json's", () => {
    expect(versionLiteralProblems(sources(), pkg.version)).toEqual([]);
  });

  it("at run time, no declaration of the command's build carries the release's version", () => {
    expect(buildDeclarations().filter((d) => d.version === UMBRADB_VERSION)).toEqual([]);
  });

  describe("negative controls", () => {
    const FILE = "src/backbone/core-digest/core-digest.ts";
    const at = (text: string, file = FILE): SourceText => ({ file, text });
    const scan = (text: string, file = FILE) =>
      scanDeclarations(at(text, file), stringConstants([at(text, file)])).problems;

    it("core-digest's declaration with the build's version fails, with its line and id", () => {
      const found = [
        'import { z } from "zod";',
        'import { UMBRADB_VERSION } from "../../config/build.js";',
        'import { defineModule } from "../../modules/declaration.js";',
        "",
        "export const CORE_DIGEST = defineModule({",
        '  id: "core-digest",',
        "  version: UMBRADB_VERSION,",
        '  requires: ["blocks"],',
        "  provides: [],",
        "  startsMidChain: true,",
        "  configSchema: z.object({}),",
        "  migrations: [],",
        "  points: {},",
        "});",
      ].join("\n");
      expect(scan(found)).toEqual([`${FILE}:5: core-digest declares version UMBRADB_VERSION, ${OWN_VERSION_RULE}`]);
      expect(scan(found.replace("version: UMBRADB_VERSION", 'version: "0.10.0"'))).toEqual([]);
    });

    it("fails when the scan finds no declaration of a part of the build, whatever its form", () => {
      const all = sources();
      const without = all.filter((given) => given.file !== FILE);
      expect(without).toHaveLength(all.length - 1);
      expect(declarationProblems(without, BUILD_IDS)).toEqual([
        "no declaration of core-digest found in src/: the scan cannot check its version",
      ]);
      // An id the scan cannot read (computed) is not found either.
      const computed = all.map((given) =>
        given.file === FILE
          ? { file: FILE, text: given.text.replace('id: "core-digest"', 'id: ["core", "digest"].join("-")') }
          : given,
      );
      expect(computed.find((given) => given.file === FILE)?.text).toContain('["core", "digest"].join("-")');
      expect(declarationProblems(computed, BUILD_IDS)).toEqual([
        "no declaration of core-digest found in src/: the scan cannot check its version",
      ]);
    });

    it("fails on the release's version written in another file of src/, or a build.ts constant not package.json's", () => {
      const build = { file: BUILD_FILE, text: 'export const UMBRADB_VERSION = "0.20.0";' };
      expect(versionLiteralProblems([build], "0.20.0")).toEqual([]);
      expect(versionLiteralProblems([build, at('export const V = "0.20.0";', "src/admin/x.ts")], "0.20.0")).toEqual([
        `src/admin/x.ts:1: writes the build's version "0.20.0"`,
      ]);
      expect(versionLiteralProblems([build], "0.20.1")).toEqual([
        `src/config/build.ts's UMBRADB_VERSION is ["0.20.0"], not package.json's "0.20.1" once`,
      ]);
    });
  });
});
