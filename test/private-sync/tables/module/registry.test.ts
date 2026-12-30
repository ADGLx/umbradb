import { describe, expect, it } from "vitest";

import {
  DATE_MAP_COLUMNS,
  namePresence,
  type NamePart,
  type PresenceState,
  RegistrationError,
  type SubmoduleBuilder,
  SubmoduleRegistry,
  TOGETHER,
} from "../../../../src/private-sync/tables/module/index.js";

/**
 * The registry of a sync module's submodules, and which names it publishes: a name is present when every part it has
 * runs and every name it depends on is present; a name whose table stopped keeps its file.
 */

const builder: SubmoduleBuilder = { start: async () => ({ files: {} }), block: async () => ({}), close: async () => undefined };
const reg = (id: string, names: Record<string, readonly NamePart[]>) => ({ id, names, builder });

describe("the registry of a sync module's submodules", () => {
  it("takes each part of a name once, a name's file and table from two submodules, in registration order", () => {
    const registry = new SubmoduleRegistry("mod-shielded");
    registry.register(reg("files", { commitments: ["file"], nullifiers: ["file", "table"] }));
    registry.register(reg("outputs", { commitments: ["table"] }));
    expect(registry.registrations.map((r) => r.id)).toEqual(["files", "outputs"]);
    expect(registry.holder("commitments", "file")).toBe("files");
    expect(registry.holder("commitments", "table")).toBe("outputs");
    expect(registry.holder("paths", "file")).toBeUndefined();
  });

  it("refuses a part registered twice, a name the module does not have or writes itself, a table of a name with none, and an id its folder keeps", () => {
    const registry = new SubmoduleRegistry("mod-shielded");
    registry.register(reg("a", { commitments: ["file"] }));
    expect(() => registry.register(reg("b", { commitments: ["file"] }))).toThrow(/the file of commitments is a's already/);
    expect(() => registry.register(reg("b", { spends: ["file"] }))).toThrow(/mod-shielded has no name spends/);
    expect(() => registry.register(reg("b", { "date-map": ["file"] }))).toThrow(/writes date-map itself/);
    expect(() => new SubmoduleRegistry("mod-dust").register(reg("b", { spends: ["table"] }))).toThrow(/spends has no table/);
    expect(() => registry.register(reg("b", {}))).toThrow(/registers no name/);
    expect(() => registry.register(reg("b", { nullifiers: [] }))).toThrow(/gives no part of nullifiers/);
    expect(() => registry.register(reg("a", { nullifiers: ["file"] }))).toThrow(/registered with mod-shielded already/);
    // A submodule's folder in the module's is named by its id: not one the module keeps for itself.
    for (const id of ["date-map", "module.json"]) expect(() => registry.register(reg(id, { nullifiers: ["file"] }))).toThrow(/keeps its own .* in its folder/);
    expect(() => registry.register({ id: "c", names: { nullifiers: ["file"] }, builder: { start: builder.start } as never })).toThrow(/builder has no block/);
    // A refused registration takes no part.
    expect(registry.holder("nullifiers", "file")).toBeUndefined();
  });

  it("closes to registrations when the module starts its first build", () => {
    const registry = new SubmoduleRegistry("mod-dust");
    registry.close();
    expect(registry.closed).toBe(true);
    expect(() => registry.register(reg("late", { spends: ["file"] }))).toThrow(RegistrationError);
  });
});

/** A presence state: `parts` as `name/part` → submodule, the submodules not running, the tables stopped. */
function state(parts: Record<string, string>, notRunning: Record<string, string> = {}, stopped: Record<string, string> = {}): PresenceState {
  return {
    holder: (name, part) => parts[`${name}/${part}`],
    notRunning: (id) => notRunning[id],
    stopped: (name) => stopped[name],
  };
}

const shieldedAll = { "commitments/file": "c", "commitments/table": "o", "nullifiers/file": "n", "nullifiers/table": "n", "paths/file": "p", "paths/table": "p" };

const summary = (module: "mod-shielded" | "mod-dust", s: PresenceState) =>
  Object.fromEntries(namePresence(module, s).map((p) => [p.name, p.present ? (p.table ? "served" : "file") : "absent"]));

describe("which names a sync module publishes", () => {
  it("every name when every part runs, the date map with its two columns", () => {
    expect(summary("mod-shielded", state(shieldedAll))).toEqual({ commitments: "served", nullifiers: "served", paths: "served", "date-map": "file" });
    expect(DATE_MAP_COLUMNS["mod-shielded"]).toEqual(["commitments", "nullifiers"]);
  });

  it("a name with one part only is absent, and so are the names that depend on it", () => {
    const { "commitments/table": _, ...noTable } = shieldedAll;
    const presence = namePresence("mod-shielded", state(noTable));
    expect(presence.map((p) => [p.name, p.present])).toEqual([
      ["commitments", false],
      ["nullifiers", true],
      ["paths", false],
      ["date-map", false],
    ]);
    expect(presence[0]!.reason).toBe("no submodule gives its table");
    expect(presence[2]!.reason).toMatch(/its tree's size is commitments's, which is absent/);
    expect(presence[3]!.reason).toMatch(/its column commitments is absent/);
  });

  it("a submodule that is not running takes its names, with its reason", () => {
    const presence = namePresence("mod-shielded", state(shieldedAll, { n: "its start failed: no disk" }));
    expect(presence.find((p) => p.name === "nullifiers")).toMatchObject({ present: false, reason: "n, which gives its file, is not running: its start failed: no disk" });
    expect(presence.find((p) => p.name === "date-map")!.present).toBe(false);
    expect(presence.find((p) => p.name === "paths")!.present).toBe(true);
  });

  it("a name whose table stopped stays present without its table, and keeps the names that depend on it", () => {
    const presence = namePresence("mod-shielded", state(shieldedAll, {}, { commitments: "no layout holds it" }));
    expect(summary("mod-shielded", state(shieldedAll, {}, { commitments: "no layout holds it" }))).toEqual({
      commitments: "file",
      nullifiers: "served",
      paths: "served",
      "date-map": "file",
    });
    expect(presence[0]!.reason).toBe("its table is not served: no layout holds it");
  });

  it("with no submodule, no name: a manifest with none", () => {
    expect(namePresence("mod-dust", state({})).every((p) => !p.present)).toBe(true);
  });

  it("for mod-dust: generation-paths needs first-coins, the date map spends and first-coins, paths its own leaves", () => {
    const dust = { "spends/file": "s", "paths/file": "p", "paths/table": "p", "first-coins/file": "f", "first-coins/table": "f", "first-coins-changes/file": "f", "generation-paths/file": "g", "generation-paths/table": "g" };
    expect(summary("mod-dust", state(dust))).toEqual({ spends: "file", paths: "served", "first-coins": "served", "first-coins-changes": "file", "generation-paths": "served", "date-map": "file" });
    expect(summary("mod-dust", state(dust, { f: "dropped" }))).toEqual({ spends: "file", paths: "served", "first-coins": "absent", "first-coins-changes": "absent", "generation-paths": "absent", "date-map": "absent" });
  });

  it("for mod-dust: first-coins and first-coins-changes come together, with the names that depend on first-coins", () => {
    expect(TOGETHER["mod-dust"]).toEqual([["first-coins", "first-coins-changes"]]);
    expect(TOGETHER["mod-shielded"]).toEqual([]);
    const dust = { "spends/file": "s", "first-coins/file": "f", "first-coins/table": "f", "first-coins-changes/file": "c", "generation-paths/file": "g", "generation-paths/table": "g" };
    expect(summary("mod-dust", state(dust))).toMatchObject({ "first-coins": "served", "first-coins-changes": "file", "generation-paths": "served", "date-map": "file" });
    // The change log's submodule not running: the map leaves with it, and what depends on the map.
    const presence = namePresence("mod-dust", state(dust, { c: "its start failed: no disk" }));
    expect(summary("mod-dust", state(dust, { c: "its start failed: no disk" }))).toEqual({
      spends: "file",
      paths: "absent",
      "first-coins": "absent",
      "first-coins-changes": "absent",
      "generation-paths": "absent",
      "date-map": "absent",
    });
    expect(presence.find((p) => p.name === "first-coins")!.reason).toBe(
      "it comes with first-coins-changes, which is absent: c, which gives its file, is not running: its start failed: no disk",
    );
    // No change log registered at all: the same.
    const { "first-coins-changes/file": _, ...noLog } = dust;
    expect(summary("mod-dust", state(noLog))["first-coins"]).toBe("absent");
    // The map's table stopped: the map stays with its file, and so does its change log.
    expect(summary("mod-dust", state(dust, {}, { "first-coins": "no layout holds it" }))).toMatchObject({ "first-coins": "file", "first-coins-changes": "file", "generation-paths": "served" });
  });
});
