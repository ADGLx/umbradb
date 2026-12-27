import { readFileSync } from "node:fs";
import type { DatabasePartsInput } from "../../src/config/database-parts.js";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import { buildCoreVersion, CORE_VERSION, type CoreVersion, UMBRADB_VERSION } from "../../src/config/build.js";
import {
  CORE_ENTRY_ID,
  type CoreSettings,
  coreEntry,
  defineConfig,
  type Entry,
  type UmbraConfig,
  versionEntry,
} from "../../src/config/entries.js";
import { plainData } from "../../src/config/plain-data.js";
import { LEDGER_RELEASES } from "../../src/ledger/releases.js";
import { defineModule, type ModuleDeclaration } from "../../src/modules/declaration.js";
import { validateDeclarations } from "../../src/modules/validation.js";
import { declaration, userModules } from "../modules/declarations.js";
import { CORE_SETTINGS, prices, REPOSITORY, stats } from "./config-fixtures.js";

/**
 * The builders fill each entry's identity and version from the build, and return plain data:
 * - `coreEntry` sets the id `core` and the core version (the UmbraDB version and the ledger packages the build
 *   carries);
 * - a module's `entry` sets its id and version from the imported declaration (`defineModule` gives every declaration
 *   one);
 * - `versionEntry` takes a version the build does not carry.
 *
 * Static checks (`[STATIC]`): a misspelled `core` field, a wrong field type and a module `entry` given another
 * module's settings are type errors. They are shown by `// @ts-expect-error` lines, which `tsc --noEmit`
 * (`npm run typecheck`) fails as unused if the error is gone, like the module declaration's type checks. The committed
 * negative control is a builder typed loosely, which accepts each of them. `./typed-config.test.ts` compiles a
 * configuration file with the TypeScript compiler and checks each error's position and words.
 */

/** The `config` an entry builder takes. */
type ConfigOf<B> = B extends (entry: infer E) => unknown ? (E extends { config: infer C } ? C : never) : never;

/**
 * True when a builder `B` accepts the settings type `C` (structurally: an unknown property of a fresh literal is caught
 * by the compiler's excess-property check, which a type cannot express — those cases are `@ts-expect-error` lines).
 */
type Accepts<B, C> = [C] extends [ConfigOf<B>] ? true : false;

/** A builder typed loosely: what the builders would be if `config` were not typed by the schema (the negative control). */
const loose = (entry: { start: number; stop?: number; config: Readonly<Record<string, unknown>> }) => entry;

type CoreSettingsGiven = typeof CORE_SETTINGS;
type StatsSettings = z.input<typeof stats.configSchema>;
type PricesSettings = z.input<typeof prices.configSchema>;

describe("a misspelled core field is a type error", () => {
  it("rejects an unknown field written for a known one, required or optional", () => {
    const required = () =>
      coreEntry({
        start: 0,
        config: {
          network: "preprod",
          node: "ws://127.0.0.1:9944",
          // @ts-expect-error `databse` is not a field of the core entry (the field is `database`).
          databse: "postgres://indexer@db/umbradb",
        },
      });
    const optional = () =>
      coreEntry({
        start: 0,
        config: {
          ...CORE_SETTINGS,
          // @ts-expect-error `retainState` is not a field of the core entry (the field is `retainStates`).
          retainState: 1000,
        },
      });
    expectTypeOf(required).toBeFunction();
    expectTypeOf(optional).toBeFunction();
  });

  it("control: the same entries with the fields spelled right compile", () => {
    const right = coreEntry({
      start: 0,
      config: { ...CORE_SETTINGS, database: { kind: "postgres", host: "db", user: "u", name: "n" }, retainStates: 1000 },
    });
    expectTypeOf(right.config).toEqualTypeOf<CoreSettings>();
    expectTypeOf<Accepts<typeof coreEntry, CoreSettingsGiven>>().toEqualTypeOf<true>();
    expectTypeOf<Accepts<typeof coreEntry, Omit<CoreSettingsGiven, "database"> & { databse: string }>>().toEqualTypeOf<
      false
    >();
  });
});

describe("a wrong field type is a type error", () => {
  it("rejects a string where the core entry has an integer, and where it has a boolean", () => {
    const integer = () =>
      coreEntry({
        start: 0,
        config: {
          ...CORE_SETTINGS,
          // @ts-expect-error `livenessTimeoutMs` is an integer, not the string "30000".
          livenessTimeoutMs: "30000",
        },
      });
    const boolean = () =>
      coreEntry({
        start: 0,
        config: {
          ...CORE_SETTINGS,
          // @ts-expect-error `developmentOptIn` is a boolean.
          developmentOptIn: "true",
        },
      });
    const network = () =>
      coreEntry({
        start: 0,
        config: {
          ...CORE_SETTINGS,
          // @ts-expect-error `network` is one of the five networks.
          network: "mainnet-beta",
        },
      });
    expectTypeOf(integer).toBeFunction();
    expectTypeOf(boolean).toBeFunction();
    expectTypeOf(network).toBeFunction();
    expectTypeOf<Accepts<typeof coreEntry, CoreSettingsGiven & { livenessTimeoutMs: string }>>().toEqualTypeOf<false>();
    expectTypeOf<Accepts<typeof coreEntry, CoreSettingsGiven & { livenessTimeoutMs: number }>>().toEqualTypeOf<true>();
  });

  it("rejects a module setting of the wrong type, which the module's schema types", () => {
    const wrong = () =>
      stats.entry({
        start: 0,
        config: {
          // @ts-expect-error `pollMs` is a number in stats's schema.
          pollMs: "1000",
        },
      });
    expectTypeOf(wrong).toBeFunction();
  });
});

describe("a module entry given another module's settings is a type error", () => {
  it("rejects prices's settings in stats's entry, written there or built first", () => {
    const written = () =>
      stats.entry({
        start: 0,
        config: {
          pollMs: 1000,
          // @ts-expect-error `feedUrl` is prices's setting, not stats's.
          feedUrl: "https://feed.example",
        },
      });
    const settings: PricesSettings = { feedUrl: "https://feed.example" };
    // @ts-expect-error prices's settings lack stats's `pollMs`.
    const built = () => stats.entry({ start: 0, config: settings });
    expectTypeOf(written).toBeFunction();
    expectTypeOf(built).toBeFunction();
    expectTypeOf<Accepts<typeof stats.entry, PricesSettings>>().toEqualTypeOf<false>();
    expectTypeOf<Accepts<typeof prices.entry, StatsSettings>>().toEqualTypeOf<false>();
  });

  it("control: each module's own settings are accepted, defaults and optional fields left out", () => {
    expectTypeOf<Accepts<typeof stats.entry, { pollMs: number }>>().toEqualTypeOf<true>();
    expectTypeOf<Accepts<typeof prices.entry, PricesSettings>>().toEqualTypeOf<true>();
    expectTypeOf<StatsSettings>().toEqualTypeOf<{ limit?: number | undefined; pollMs: number; token?: string | undefined }>();
    const entry = stats.entry({ start: 0, config: { pollMs: 1000 } });
    // defineModule infers a declaration's id as a string: a `const` type parameter, which would keep the literal,
    // would also make its lists read-only. The value is the declaration's, below.
    expectTypeOf(entry.id).toEqualTypeOf<string>();
    expectTypeOf(entry.config).toEqualTypeOf<StatsSettings>();
  });
});

describe("negative control: a builder typed loosely accepts every one of these", () => {
  it("accepts the misspelled field, the wrong type and the other module's settings", () => {
    const misspelled = loose({ start: 0, config: { network: "preprod", node: "ws://n", databse: "postgres://db" } });
    const wrongType = loose({ start: 0, config: { ...CORE_SETTINGS, livenessTimeoutMs: "30000" } });
    const otherModule = loose({ start: 0, config: { pollMs: 1000, feedUrl: "https://feed.example" } });
    expect([misspelled, wrongType, otherModule]).toHaveLength(3);
    expectTypeOf<Accepts<typeof loose, CoreSettingsGiven & { livenessTimeoutMs: string }>>().toEqualTypeOf<true>();
    expectTypeOf<Accepts<typeof loose, Omit<CoreSettingsGiven, "database"> & { databse: string }>>().toEqualTypeOf<
      true
    >();
    expectTypeOf<Accepts<typeof loose, PricesSettings>>().toEqualTypeOf<true>();
  });
});

describe("the core entry's settings are typed as the settings table lists them", () => {
  it("rejects a field the core settings do not list, and requires the node", () => {
    const unlisted = () =>
      coreEntry({
        start: 0,
        // @ts-expect-error `instanceId` is no core setting.
        config: { ...CORE_SETTINGS, instanceId: "wallet-1" },
      });
    expectTypeOf(unlisted).toBeFunction();
    // Types, not literals: an object built first gets no excess-property check (an unlisted key is the validation's).
    type Minimal = { network: "preprod"; database: DatabasePartsInput };
    type Given = Minimal & { node: string };
    expectTypeOf<Accepts<typeof coreEntry, Given>>().toEqualTypeOf<true>();
    expectTypeOf<Accepts<typeof coreEntry, Minimal>>().toEqualTypeOf<false>();
    // A connection string is no database setting.
    expectTypeOf<Accepts<typeof coreEntry, { network: "preprod"; database: string; node: string }>>().toEqualTypeOf<false>();
    // The negative control: the loose builder accepts each of them.
    expectTypeOf<Accepts<typeof loose, Minimal>>().toEqualTypeOf<true>();
  });

  it("accepts every field of the table", () => {
    const core = coreEntry({
      start: 0,
      stop: 99,
      config: {
        network: "custom",
        genesisHash: `0x${"ab".repeat(32)}`,
        ledgerTable: {
          rows: [{ specVersionMin: 0, specVersionMax: 1_999_999, ledger: "v8" }],
          pins: [{ height: 1_774_492, hash: `0x${"38".repeat(32)}`, specVersion: 1_000_000 }],
        },
        ledgerSources: { v8: "vendored", v9: "released" },
        sweep: "on",
        retainStates: 0,
        database: { kind: "postgres", host: "db", port: 5432, user: "indexer", password: "p", name: "umbradb", ssl: "require" },
        node: "ws://127.0.0.1:9944",
        listen: { api: "0.0.0.0:8080", admin: "0.0.0.0:8081" },
        tipCap: 600,
        prefetchWindow: 64,
        backoffCeilingMs: 30_000,
        backupAtStop: "/backups/at-stop.dump",
        livenessTimeoutMs: 30_000,
        apiReadTimeoutMs: 30_000,
        apiNextHeightWaitMs: 10_000,
        apiDocs: "ui",
        slowBlockMs: 60_000,
        followingThreshold: 3,
        readinessLag: 10,
        fullPageWritesOffAllowed: false,
        developmentOptIn: false,
        reclamationCache: { keys: 100_000, verify: false },
        ledgerNodeCacheBytes: 201_326_592,
      },
    });
    expect(plainData(core)).toEqual(core);
  });
});

describe("coreEntry fills the id core and the build's core version", () => {
  const config: CoreSettings = { ...CORE_SETTINGS };

  it("returns { id, start, version, config }, with the version from the build", () => {
    const entry = coreEntry({ start: 0, config });
    expect(entry).toEqual({ id: "core", start: 0, version: buildCoreVersion(), config });
    expect(Object.keys(entry)).toEqual(["id", "start", "version", "config"]);
    expect(entry.config).toBe(config);
    expect(CORE_ENTRY_ID).toBe("core");
    expectTypeOf(entry.id).toEqualTypeOf<"core">();
    expectTypeOf(entry.version).toEqualTypeOf<CoreVersion>();
  });

  it("keeps a stop, and leaves out a stop that is absent or undefined", () => {
    expect(coreEntry({ start: 10, stop: 20, config })).toEqual({
      id: "core",
      start: 10,
      stop: 20,
      version: buildCoreVersion(),
      config,
    });
    expect("stop" in coreEntry({ start: 10, config })).toBe(false);
    expect("stop" in coreEntry({ start: 10, stop: undefined, config })).toBe(false);
  });

  it("returns plain data", () => {
    const entry = coreEntry({ start: 0, stop: 5, config });
    expect(plainData(entry)).toEqual(entry);
  });

  it("built without types, passes an unknown property through for validation, and fills id and version anyway", () => {
    const untyped = coreEntry({ start: 0, config, id: "x", version: "9.9.9", extra: 1 } as never);
    expect(untyped).toEqual({ id: "core", start: 0, version: buildCoreVersion(), config, extra: 1 });
    expect("config" in coreEntry({ start: 0 } as never)).toBe(false);
  });
});

describe("the build's core version", () => {
  const manifest = JSON.parse(readFileSync(join(REPOSITORY, "package.json"), "utf8")) as { version: string };

  it("is { umbradb: the core's own version, ledgers: one item per ledger version the build carries }", () => {
    expect(UMBRADB_VERSION).toBe(manifest.version);
    expect(buildCoreVersion()).toEqual({
      umbradb: CORE_VERSION,
      // In release order: v8, v9 as runtime 2.0 built it (rc.3), v9 as runtime 2.1.0 built it (rc.5), v9 (9.1.0.1).
      ledgers: (["v8", "v9-rc3", "v9-rc5", "v9"] as const).map((ledger) => ({
        ledger,
        versionName: LEDGER_RELEASES[ledger].versionName,
        packages: LEDGER_RELEASES[ledger].packages.map(({ name, version, sha256 }) => ({ name, version, sha256 })),
      })),
    });
  });

  it("is a new plain object at every call", () => {
    const first = buildCoreVersion();
    expect(buildCoreVersion()).not.toBe(first);
    expect(buildCoreVersion().ledgers).not.toBe(first.ledgers);
    expect(plainData(first)).toEqual(first);
  });
});

describe("versionEntry takes a version this build does not carry", () => {
  it("an earlier revision, with its recorded config", () => {
    const entry = versionEntry({ id: "stats", start: 1, version: "1.0.0", config: { foo: 1 } });
    expect(entry).toEqual({ id: "stats", start: 1, version: "1.0.0", config: { foo: 1 } });
    expect(Object.keys(entry)).toEqual(["id", "start", "version", "config"]);
    expectTypeOf(entry.id).toEqualTypeOf<"stats">();
  });

  it("a later, scheduled revision, without a config", () => {
    const entry = versionEntry({ id: "stats", start: 50, version: "1.1.0" });
    expect(entry).toEqual({ id: "stats", start: 50, version: "1.1.0" });
    expect("config" in entry).toBe(false);
    expect(versionEntry({ id: "stats", start: 50, stop: 90, version: "1.1.0", config: undefined })).toEqual({
      id: "stats",
      start: 50,
      stop: 90,
      version: "1.1.0",
    });
  });

  it("an earlier revision of the core, whose version is a core version", () => {
    const version: CoreVersion = { umbradb: "0.9.4", ledgers: [] };
    const entry = versionEntry({ id: "core", start: 0, version, config: { network: "preprod" } });
    expect(entry).toEqual({ id: "core", start: 0, version, config: { network: "preprod" } });
    expectTypeOf(entry.version).toEqualTypeOf<CoreVersion>();
    // @ts-expect-error the core's version is a core version, { umbradb, ledgers }, not a semver string.
    const semver = () => versionEntry({ id: "core", start: 0, version: "0.9.4" });
    expectTypeOf(semver).toBeFunction();
  });

  it("types its config as plain data, loosely: any field, but no function", () => {
    // @ts-expect-error a function is not plain data.
    const fn = () => versionEntry({ id: "stats", start: 1, version: "1.0.0", config: { onError: () => 0 } });
    expectTypeOf(fn).toBeFunction();
  });
});

describe("a module's entry builder fills its id and version from the declaration", () => {
  it("returns { id, start, version, config }, with stop when given", () => {
    expect(stats.entry({ start: 0, config: { pollMs: 1000 } })).toEqual({
      id: "stats",
      start: 0,
      version: "1.2.0",
      config: { pollMs: 1000 },
    });
    const entry = prices.entry({ start: 10, stop: 19, config: { feedUrl: "https://feed.example" } });
    expect(entry).toEqual({ id: "prices", start: 10, stop: 19, version: "0.3.1", config: { feedUrl: "https://feed.example" } });
    expect(Object.keys(entry)).toEqual(["id", "start", "stop", "version", "config"]);
    expect("stop" in stats.entry({ start: 0, stop: undefined, config: { pollMs: 1 } })).toBe(false);
    expect(plainData(entry)).toEqual(entry);
  });

  it("reads them from the declaration it was made for", () => {
    const d = defineModule(declaration("fees", { version: "2.0.1" }));
    expect(d.entry({ start: 3, config: {} })).toEqual({ id: "fees", start: 3, version: "2.0.1", config: {} });
  });

  it("is a property defineModule adds that enumeration, copies and validation do not see", () => {
    const given: ModuleDeclaration = declaration("fees");
    const keys = Object.keys(given);
    const defined = defineModule(given);
    expect(defined).toBe(given);
    expect(Object.keys(defined)).toEqual(keys);
    expect({ ...defined }).not.toHaveProperty("entry");
    expect(Object.getOwnPropertyDescriptor(defined, "entry")).toMatchObject({ enumerable: false, writable: false });
    expect(typeof defined.entry).toBe("function");
    expect(validateDeclarations(userModules([stats, prices, defined])).user).toEqual([stats, prices, defined]);
  });

  it("can be defined twice on one declaration", () => {
    const d = declaration("fees");
    expect(defineModule(defineModule(d)).entry({ start: 0, config: {} })).toMatchObject({ id: "fees" });
  });

  it("refuses a declaration it cannot add the builder to, saying to freeze it afterwards", () => {
    const frozen = Object.freeze(declaration("fees"));
    expect(() => defineModule(frozen)).toThrow(TypeError);
    expect(() => defineModule(frozen)).toThrow(
      "defineModule adds the entry builder to the declaration of fees, which is frozen, sealed or not extensible",
    );
  });
});

describe("defineConfig", () => {
  it("returns the configuration it is given", () => {
    const config: UmbraConfig = { entries: [coreEntry({ start: 0, config: { ...CORE_SETTINGS } })] };
    expect(defineConfig(config)).toBe(config);
  });

  it("takes every builder's entry", () => {
    const config = defineConfig({
      entries: [
        coreEntry({ start: 0, config: { ...CORE_SETTINGS } }),
        versionEntry({ id: "stats", start: 1, version: "1.0.0", config: { foo: 1 } }),
        stats.entry({ start: 50, config: { pollMs: 1000 } }),
        versionEntry({ id: "prices", start: 60, version: "0.4.0" }),
      ],
    });
    expectTypeOf(config.entries).toEqualTypeOf<readonly Entry[]>();
    expect(plainData(config)).toEqual(config);
  });

  it("rejects an unknown property beside entries", () => {
    // @ts-expect-error a configuration is { entries }.
    const extra = () => defineConfig({ entries: [], modules: [] });
    expectTypeOf(extra).toBeFunction();
  });
});
