import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { MOD_DUST_FIRST_COINS } from "../../../src/features/mod-dust-first-coins/mod-dust-first-coins.js";
import { MOD_DUST_REGISTRY_ITEM } from "../../../src/features/mod-dust/mod-dust.js";
import { SubmoduleRegistry } from "../../../src/private-sync/tables/module/index.js";

/**
 * `mod-dust-first-coins`' declaration: a module with no table, migration, route, topic or option of its own,
 * requiring `mod-dust`'s registry and the two core items it reads; at `on-start-api` it registers the three parts of
 * its two names. Its files import nothing of `mod-shielded`, and no route of it takes a key or an index.
 */

const FOLDER = fileURLToPath(new URL("../../../src/features/mod-dust-first-coins/", import.meta.url));

describe("mod-dust-first-coins' declaration", () => {
  it("is a module that requires the registry, dust-generations and ledger-state, with nothing of its own", () => {
    expect(MOD_DUST_FIRST_COINS).toMatchObject({ id: "mod-dust-first-coins", startsMidChain: true, migrations: [], provides: [] });
    expect(MOD_DUST_FIRST_COINS.requires).toEqual([MOD_DUST_REGISTRY_ITEM, "dust-generations", "ledger-state"]);
    expect(MOD_DUST_FIRST_COINS.topics ?? []).toEqual([]);
    expect(Object.keys(MOD_DUST_FIRST_COINS.points)).toEqual(["on-start-api"]);
    expect(MOD_DUST_FIRST_COINS.entry({ start: 0, config: {} }).id).toBe("mod-dust-first-coins");
  });

  it("registers the map and the table of first-coins and the change log with mod-dust's registry", async () => {
    const registry = new SubmoduleRegistry("mod-dust");
    const items = new Map<string, unknown>([[MOD_DUST_REGISTRY_ITEM, registry]]);
    await (MOD_DUST_FIRST_COINS.points["on-start-api"] as (p: unknown) => Promise<void>)({ items: { get: (name: string) => items.get(name) } });
    expect(registry.registrations.map((r) => [r.id, r.names])).toEqual([["mod-dust-first-coins", { "first-coins": ["file", "table"], "first-coins-changes": ["file"] }]]);
    expect([registry.holder("first-coins", "file"), registry.holder("first-coins", "table"), registry.holder("first-coins-changes", "file")]).toEqual([
      "mod-dust-first-coins",
      "mod-dust-first-coins",
      "mod-dust-first-coins",
    ]);
  });

  it("imports nothing of mod-shielded, and reads rows only by height and generation index", () => {
    const files = readdirSync(FOLDER).filter((file) => file.endsWith(".ts"));
    expect(files.sort()).toEqual(["builder.ts", "mod-dust-first-coins.ts", "rows.ts", "source.ts"]);
    for (const file of files) {
      const source = readFileSync(join(FOLDER, file), "utf8");
      const imported = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]!);
      expect(imported.filter((path) => path.includes("mod-shielded")), file).toEqual([]);
      // No statement selects by owner, nonce or commitment: a server's reads never depend on a wallet's keys.
      expect(source.match(/WHERE[^;`]*\b(owner|nonce|commitment)\b\s*=/g), file).toBeNull();
    }
  });
});
