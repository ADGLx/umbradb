import { z } from "zod";
import { describe, expect, it } from "vitest";
import { commandBuild, CORE_MODULES, BACKBONE } from "../../src/cli/build-modules.js";
import { buildCoreVersion } from "../../src/config/build.js";
import { coreEntry, versionEntry } from "../../src/config/entries.js";
import { plainData } from "../../src/config/plain-data.js";
import { processCoreEntry } from "../../src/config/process.js";
import { redactor } from "../../src/config/redact.js";
import { configSecrets, validateConfig } from "../../src/config/validate.js";
import { UmbraError } from "../../src/db/errors.js";
import { defineModule, type ModuleDeclaration } from "../../src/modules/declaration.js";
import { validateDeclarations } from "../../src/modules/validation.js";
import { knownSecrets, refusalSecrets, resolve, resolveConfig, resolveDeclarations } from "../../src/runner/resolve.js";
import { coreSettings } from "./process-build.js";

/**
 * The resolver (`src/runner/resolve.ts`) `[CI]`: the one place where a build's declarations and its configuration are
 * assembled, for the engine, `umbradb config check`, `umbradb backup`, `umbradb restore` and the browser demo. Each
 * stage gives what the steps it replaces gave, and throws their refusals unchanged, carrying the loaded configuration's
 * secrets for the caller's redaction.
 *
 * Also the secrets known before the validation (`knownSecrets`), for a refusal that comes before it: by the kinds the
 * build's modules declare, fail closed for an entry whose module is not known yet or not readable.
 */

const MEMORY = { kind: "pglite", memory: true } as const;
/** A node URL with credentials: the core entry's secret the refusals must be redactable of. */
const NODE = "ws://reader:pw-RESOLVE-node@127.0.0.1:9/node";

/** A user module `id` with one operational setting. */
const userModule = (id: string): ModuleDeclaration =>
  defineModule({
    id,
    version: "1.2.0",
    requires: ["block-header"],
    provides: [],
    startsMidChain: true,
    migrations: [],
    points: {},
    configSchema: z.object({ pollMs: z.number().int().default(1).meta({ kind: "operational" }) }),
  });

/** A configuration on PGlite in memory, with `extra` `core` settings and further entries. */
function publicData(extra: Readonly<Record<string, unknown>> = {}, entries: readonly unknown[] = []) {
  return { entries: [coreEntry({ start: 1, config: coreSettings(MEMORY, { node: NODE, ...extra }) as never }), ...entries] };
}

/** What `body` throws. */
function thrown(body: () => unknown): unknown {
  try {
    body();
  } catch (error) {
    return error;
  }
  throw new Error("expected it to throw");
}

const ids = (parts: readonly { readonly id: string }[]) => parts.map((part) => part.id);

describe("resolveDeclarations: the command's build, validated", () => {
  it("UmbraDB's backbone and core modules, then the user modules in their order, the same objects", () => {
    const stats = userModule("stats");
    const prices = userModule("prices");
    const build = resolveDeclarations({ userModules: [prices, stats] });
    expect(build.backbone).toEqual(BACKBONE);
    expect(build.core).toEqual(CORE_MODULES);
    expect(build.user).toEqual([prices, stats]);
    expect(build.user[1]).toBe(stats);
    expect(build).toEqual(validateDeclarations(commandBuild([prices, stats])));
  });

  it("throws validateDeclarations' refusal unchanged: a user module listed twice, at its second place", () => {
    const stats = userModule("stats");
    const error = thrown(() => resolveDeclarations({ userModules: [stats, stats] }));
    const expected = thrown(() => validateDeclarations(commandBuild([stats, stats])));
    expect(error).toBeInstanceOf(UmbraError);
    expect(error).toMatchObject({ code: "duplicate-id" });
    expect((error as UmbraError).details).toEqual((expected as UmbraError).details);
    expect((error as UmbraError).message).toBe((expected as UmbraError).message);
  });

  it("validates a test's build given in place of the command's", () => {
    const stats = userModule("stats");
    const build = resolveDeclarations({ userModules: [], build: { backbone: [...BACKBONE], core: [], user: [stats] } });
    expect(build.core).toEqual([]);
    expect(build.user).toEqual([stats]);
  });
});

describe("resolveConfig: plain data, validation, the process's core revision and its written addresses", () => {
  const declarations = resolveDeclarations({ userModules: [] });

  it("gives what validateConfig and processCoreEntry give", () => {
    const data = publicData({ listen: { api: "127.0.0.1:7001" } });
    const resolved = resolveConfig({ data, file: "/a/umbradb.config.ts", declarations });
    const checked = validateConfig({ config: { file: "/a/umbradb.config.ts", data: plainData(data) }, declarations });
    expect(resolved.checked).toEqual(checked);
    expect(resolved.core).toEqual(processCoreEntry(checked));
    expect(resolved.checked.file).toBe("/a/umbradb.config.ts");
  });

  it("the written addresses, before the schema's defaults: admin null when not written, though the settings have 0.0.0.0:8081", () => {
    const silent = resolveConfig({ data: publicData(), file: null, declarations });
    expect((silent.core.settings?.listen as { admin: string }).admin).toBe("0.0.0.0:8081");
    expect(silent.surfaces).toEqual({ api: null, admin: null });
    const written = resolveConfig({
      data: publicData({ listen: { api: "127.0.0.1:7001", admin: "127.0.0.1:7002" } }),
      file: null,
      declarations,
    });
    expect(written.surfaces).toEqual({ api: "127.0.0.1:7001", admin: "127.0.0.1:7002" });
  });

  it("the addresses of the process's own core revision: the latest of the build's version, not an earlier one", () => {
    const later = coreEntry({ start: 50, config: coreSettings(MEMORY, { listen: { api: "127.0.0.1:7050" } }) as never });
    const data = { entries: [...publicData({ listen: { api: "127.0.0.1:7001" } }).entries, later] };
    const resolved = resolveConfig({ data, file: null, declarations });
    expect(resolved.core.index).toBe(1);
    expect(resolved.surfaces.api).toBe("127.0.0.1:7050");
  });

  it("throws validateConfig's refusal unchanged, carrying the configuration's secrets (configSecrets) for the redaction", () => {
    const data = publicData({}, [{ id: "stats", start: 1, version: "1.2.0", config: { pollMs: 5 } }]);
    const error = thrown(() => resolveConfig({ data, file: "/a/umbradb.config.ts", declarations }));
    const plain = plainData(data);
    const expected = thrown(() => validateConfig({ config: { file: "/a/umbradb.config.ts", data: plain }, declarations }));
    expect(error).toBeInstanceOf(UmbraError);
    expect((error as UmbraError).code).toBe("invalid-configuration");
    expect((error as UmbraError).message).toBe((expected as UmbraError).message);
    expect((error as UmbraError).details).toEqual((expected as UmbraError).details);
    const secrets = refusalSecrets(error);
    expect(secrets).toEqual(configSecrets({ config: { file: "/a/umbradb.config.ts", data: plain }, declarations }));
    expect(secrets).toEqual(expect.arrayContaining([NODE]));
    expect(redactor(secrets).text(`a text naming ${NODE}`)).not.toMatch(/pw-RESOLVE/);
  });

  it("throws processCoreEntry's refusal unchanged (no core revision of the build's version), carrying the secrets", () => {
    const version = { ...buildCoreVersion(), umbradb: "0.0.1" } as never;
    const data = { entries: [versionEntry({ id: "core", start: 1, version, config: { node: NODE } as never })] };
    const error = thrown(() => resolveConfig({ data, file: "/a/versions.config.ts", declarations }));
    const checked = validateConfig({ config: { file: "/a/versions.config.ts", data }, declarations });
    const expected = thrown(() => processCoreEntry(checked));
    expect(error).toMatchObject({ code: "invalid-configuration", details: { reason: "no-build-core-revision" } });
    expect((error as UmbraError).message).toBe((expected as UmbraError).message);
    expect(refusalSecrets(error)).toEqual(configSecrets({ config: { file: "/a/versions.config.ts", data }, declarations }));
  });

  it("the negative controls' choice of the core revision is used when given, and its refusal carries the secrets", () => {
    const data = publicData({ listen: { api: "127.0.0.1:7001" } });
    const refusal = new UmbraError("invalid-configuration", "a control's refusal", { reason: "no-build-core-revision" });
    const error = thrown(() =>
      resolveConfig({
        data,
        file: null,
        declarations,
        processCore: () => {
          throw refusal;
        },
      }),
    );
    expect(error).toBe(refusal);
    expect(refusalSecrets(error)).toEqual(expect.arrayContaining([NODE]));
  });

  it("holds the data to the plain-data rules first: a function refuses not-plain-data at its path, with no secrets read", () => {
    const data = publicData({ onError: () => 0 });
    const error = thrown(() => resolveConfig({ data, file: "/a/umbradb.config.ts", declarations }));
    expect(error).toMatchObject({ code: "not-plain-data", details: { path: "entries[0].config.onError" } });
    expect(refusalSecrets(error)).toEqual([]);
  });

  it("a value thrown that is not an object carries no secrets; neither does a refusal the resolver did not throw", () => {
    expect(refusalSecrets("a string")).toEqual([]);
    expect(refusalSecrets(new Error("other"))).toEqual([]);
  });
});

describe("resolve: the declarations, then the configuration", () => {
  it("its declarations and the checked configuration", () => {
    const stats = userModule("stats");
    const data = publicData({}, [{ id: "stats", start: 1, version: "1.2.0", config: { pollMs: 5 } }]);
    const resolved = resolve({ data, file: null, userModules: [stats] });
    expect(resolved.declarations.user).toEqual([stats]);
    expect(ids(resolved.declarations.backbone)).toEqual(ids(BACKBONE));
    expect(resolved.checked.entries.map((entry) => entry.id)).toEqual(["core", "stats"]);
    expect(resolved.core.id).toBe("core");
  });

  it("stops at the declarations: their refusal unchanged, before the configuration is validated, with no secrets", () => {
    const error = thrown(() => resolve({ data: { entries: "not validated" }, file: null, userModules: [{ id: "Bad" }] }));
    expect(error).toMatchObject({ code: "invalid-declaration" });
    expect(refusalSecrets(error)).toEqual([]);
  });

  it("then the configuration: its refusal unchanged, with its secrets", () => {
    const data = publicData({}, [{ id: "stats", start: 1, version: "1.2.0", config: {} }]);
    const error = thrown(() => resolve({ data, file: null, userModules: [] }));
    expect(error).toMatchObject({ code: "invalid-configuration", details: { reason: "invalid-entries" } });
    expect(refusalSecrets(error)).toEqual(expect.arrayContaining([NODE]));
  });
});

describe("knownSecrets: the data's secrets before the validation", () => {
  /** A user module entry of `module` holding `config`. */
  const entryOf = (id: string, config: Readonly<Record<string, unknown>>) => ({ id, start: 1, version: "1.2.0", config });
  const secretModule = defineModule({
    ...userModule("keyed"),
    configSchema: z.object({
      apiKey: z.string().meta({ kind: "secret" }),
      table: z.string().meta({ kind: "data" }),
    }),
  });
  const data = publicData({}, [entryOf("keyed", { apiKey: "pw-KNOWN-key", table: "plain-KNOWN-table" })]);

  it("with the user modules known: each entry's by its module's kinds, as the validation reads them", () => {
    const secrets = knownSecrets(data, [secretModule]);
    expect(secrets).toEqual(expect.arrayContaining([NODE, "pw-KNOWN-key"]));
    expect(secrets).not.toContain("plain-KNOWN-table");
    // The validation's own reading of them, once the build is validated, is the same.
    const declarations = resolveDeclarations({ userModules: [secretModule] });
    expect([...secrets].sort()).toEqual([...configSecrets({ config: { data: plainData(data) }, declarations })].sort());
  });

  it("with the user modules not known yet, or not readable as declarations: every string of an entry of no module the build holds", () => {
    for (const modules of [null, [null]]) {
      const secrets = knownSecrets(data, modules);
      expect(secrets).toEqual(expect.arrayContaining([NODE, "pw-KNOWN-key", "plain-KNOWN-table"]));
    }
  });

  it("data that is not plain data: the secrets of what is plain in it, read without a getter; never a throw", () => {
    const plain = [...knownSecrets(data, [secretModule])].sort();
    // A value the plain-data rules refuse, at the core entry, in a module's entry and as an entry: left out, the rest read.
    let reads = 0;
    const refused = (value: unknown) => {
      const copy = structuredClone(data) as { entries: unknown[] };
      const core = copy.entries[0] as { config: Record<string, unknown> };
      core.config.tipCap = value;
      (copy.entries[1] as { config: Record<string, unknown> }).config.onError = () => undefined;
      copy.entries.push(new Date(0));
      return copy;
    };
    for (const value of [1.5, -1, 10n, Symbol("s"), new Map(), undefined]) {
      expect([...knownSecrets(refused(value), [secretModule])].sort(), String(value)).toEqual(plain);
    }
    // A getter is never called; a cycle and an array's hole are left out.
    const withGetter = refused(1.5) as { entries: unknown[] };
    Object.defineProperty((withGetter.entries[0] as { config: object }).config, "apiReadTimeoutMs", {
      enumerable: true,
      get: () => {
        reads += 1;
        return 5;
      },
    });
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    withGetter.entries.push(cycle);
    withGetter.entries.length += 1;
    expect([...knownSecrets(withGetter, [secretModule])].sort()).toEqual(plain);
    expect(reads).toBe(0);
    // Data that cannot be read at all, or holds nothing plain: none.
    expect(knownSecrets({ entries: [() => undefined] }, [])).toEqual([]);
    expect(knownSecrets(new Proxy({}, { ownKeys: () => { throw new Error("trap"); } }), null)).toEqual([]);
    expect(knownSecrets(null, null)).toEqual([]);
    expect(knownSecrets(() => undefined, null)).toEqual([]);
  });
});
