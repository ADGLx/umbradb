import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { MOD_DUST, MOD_DUST_REGISTRY_ITEM } from "../../../src/features/mod-dust/mod-dust.js";

/**
 * `mod-dust` stands alone: no file of `src/features/mod-dust/` imports `mod-shielded`, so either sync module runs
 * without the other; and its declaration is the one a configuration enables.
 */

const FOLDER = fileURLToPath(new URL("../../../src/features/mod-dust/", import.meta.url));

describe("mod-dust's files", () => {
  it("import nothing of mod-shielded", () => {
    const files = readdirSync(FOLDER).filter((file) => file.endsWith(".ts"));
    expect(files.sort()).toEqual(["chain.ts", "era.ts", "mod-dust.ts"]);
    for (const file of files) {
      const source = readFileSync(join(FOLDER, file), "utf8");
      const imported = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]!);
      expect(imported.filter((path) => path.includes("mod-shielded")), file).toEqual([]);
    }
  });

  it("declare a module with its registry item, its topic and no migration", () => {
    expect(MOD_DUST).toMatchObject({ id: "mod-dust", startsMidChain: true, migrations: [] });
    expect(MOD_DUST.provides).toEqual([{ name: MOD_DUST_REGISTRY_ITEM, lifetimes: ["process"] }]);
    expect(MOD_DUST.requires).toEqual(["blocks", "chain-identity", "ledger-version", "ledger-parameters", "db"]);
    expect(MOD_DUST.topics?.map((t) => t.name)).toEqual(["generations"]);
    expect(MOD_DUST.entry({ start: 0, config: { folder: "data/mod-dust" } }).id).toBe("mod-dust");
  });
});
