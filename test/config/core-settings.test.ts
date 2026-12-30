import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import {
  CORE_SCHEMA,
  CORE_VERSION_SCHEMA,
  DEFAULT_ADMIN_ADDRESS,
  HASH_HEX,
  HEX_BYTES,
  hashHex,
  hexBytes,
  MAX_NEXT_HEIGHT_WAIT_MS,
} from "../../src/config/core-settings.js";
import { nodeBatchSizeOf } from "../../src/backbone/core-chain/core-chain.js";
import { buildCoreVersion } from "../../src/config/build.js";
import type { CoreSettings } from "../../src/config/entries.js";
import { fieldKinds } from "../../src/config/validate.js";
import { MAX_READ_TIMEOUT_MS } from "../../src/db/read-options.js";
import { DEFAULT_RANGE_BYTES, DEFAULT_RANGE_HEIGHTS, MIN_RANGE_BYTES } from "../../src/modules/route.js";
import { builtInLedgerTable } from "../../src/ledger/networks.js";
import { validateDeclarations } from "../../src/modules/validation.js";
import { declaration } from "../modules/declarations.js";

/**
 * The table of `core` settings. The `core` entry's settings are a zod schema. Each field has its kind on its outermost
 * schema (`schema.shape[field].meta().kind`, as in a module's settings) and its default. The table below is the specified table written out; the schemas must say the
 * same.
 *
 * The type the builders take (`CoreSettings`, `src/config/entries.ts`) is held equal to the schema's input type,
 * so the two cannot drift apart.
 */

/** What a field is when the configuration leaves it out: its default, required, or absent. */
type Absent = { readonly default: unknown } | "required" | "absent";

/** The specified table: each field's kind and what it is when left out. */
const TABLE: Readonly<Record<string, readonly [string, Absent]>> = {
  network: ["data", "required"],
  genesisHash: ["data", "absent"],
  // The network's built-in ledger table; the required settings below name preprod.
  ledgerTable: ["data", { default: builtInLedgerTable("preprod") }],
  ledgerSources: ["data", { default: { v8: "vendored", "v9-rc3": "vendored", "v9-rc5": "vendored", v9: "vendored", v10: "vendored" } }],
  sweep: ["data", { default: "on" }],
  retainStates: ["data", { default: 0 }],
  // Operational, with its `password` part secret (`src/config/redact.ts`).
  database: ["operational", "required"],
  listen: ["operational", { default: { admin: "0.0.0.0:8081" } }],
  tipCap: ["operational", { default: 600 }],
  prefetchWindow: ["operational", { default: 64 }],
  ledgerRootInterval: ["operational", { default: 600 }],
  nodeBatchBlocks: ["operational", { default: 8 }],
  backoffCeilingMs: ["operational", { default: 30_000 }],
  backupAtStop: ["operational", "absent"],
  // SIGUSR2 writes a backup there.
  backupOnSignal: ["operational", "absent"],
  livenessTimeoutMs: ["operational", { default: 30_000 }],
  apiReadTimeoutMs: ["operational", { default: 30_000 }],
  apiFinishTimeoutMs: ["operational", { default: 20_000 }],
  // How long a request for the next height is held; 0 holds none.
  apiNextHeightWaitMs: ["operational", { default: 10_000 }],
  // The bounds of one answer of a route that serves a range of heights.
  apiRangeHeights: ["operational", { default: 1_000 }],
  apiRangeBytes: ["operational", { default: 16_777_216 }],
  apiDocs: ["operational", { default: "off" }],
  // The module API listener's cross-origin answers: none unless given.
  apiCorsOrigins: ["operational", "absent"],
  slowBlockMs: ["operational", { default: 60_000 }],
  followingThreshold: ["operational", { default: 3 }],
  readinessLag: ["operational", "absent"],
  fullPageWritesOffAllowed: ["operational", { default: false }],
  developmentOptIn: ["operational", { default: false }],
  // core-ledger-state's copy of the counts and child lists its reclamation reads: at most how many keys, and whether
  // every read is also made on the database.
  reclamationCache: ["operational", { default: { keys: 100_000, verify: false } }],
  ledgerNodeCacheBytes: ["operational", { default: 201_326_592 }],
  node: ["secret", "required"],
};

const REQUIRED = { network: "preprod", database: { kind: "pglite", memory: true }, node: "ws://127.0.0.1:9944" };

describe("the core entry's fields, kinds and defaults", () => {
  it("every field of the table with its kind", () => {
    expect(fieldKinds(CORE_SCHEMA)).toEqual(Object.fromEntries(Object.entries(TABLE).map(([f, [kind]]) => [f, kind])));
  });

  it("each field left out takes its default, is required, or stays absent", () => {
    const parsed = CORE_SCHEMA.parse(REQUIRED) as Record<string, unknown>;
    for (const [field, [, absent]] of Object.entries(TABLE)) {
      if (absent === "required") {
        expect(parsed[field], field).toEqual((REQUIRED as Record<string, unknown>)[field]);
        const { [field]: _left, ...without } = REQUIRED as Record<string, unknown>;
        const issues = CORE_SCHEMA.safeParse(without).error?.issues ?? [];
        expect(issues.map((issue) => issue.path), field).toEqual([[field]]);
      } else if (absent === "absent") {
        expect(field in parsed, field).toBe(false);
      } else {
        expect(parsed[field], field).toEqual(absent.default);
      }
    }
  });

  it("a declaration with these settings passes the declaration validation (field-no-kind)", () => {
    const set = { backbone: [], core: [], user: [declaration("settings-like", { configSchema: CORE_SCHEMA })] };
    expect(() => validateDeclarations(set)).not.toThrow();
  });

  it("the admin listener's default address", () => {
    expect(DEFAULT_ADMIN_ADDRESS).toBe("0.0.0.0:8081");
  });

  it("apiReadTimeoutMs is a whole number from 1 to 2,147,483,647, the read option's bounds", () => {
    expect(MAX_READ_TIMEOUT_MS).toBe(2_147_483_647);
    const read = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, apiReadTimeoutMs: value }).success;
    expect([1, 30_000, MAX_READ_TIMEOUT_MS].map(read)).toEqual([true, true, true]);
    expect([0, MAX_READ_TIMEOUT_MS + 1, 1.5, "1000"].map(read)).toEqual([false, false, false, false]);
  });

  it("apiFinishTimeoutMs is a whole number from 1 to 2,147,483,647, the longest a Node.js timer waits", () => {
    const finish = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, apiFinishTimeoutMs: value }).success;
    expect([1, 20_000, MAX_READ_TIMEOUT_MS].map(finish)).toEqual([true, true, true]);
    expect([0, MAX_READ_TIMEOUT_MS + 1, 1.5, "1000"].map(finish)).toEqual([false, false, false, false]);
  });

  it("apiNextHeightWaitMs is a whole number from 0, which holds no request, to 20,000", () => {
    expect(MAX_NEXT_HEIGHT_WAIT_MS).toBe(20_000);
    const read = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, apiNextHeightWaitMs: value }).success;
    expect([0, 1, 10_000, MAX_NEXT_HEIGHT_WAIT_MS].map(read)).toEqual([true, true, true, true]);
    expect([-1, MAX_NEXT_HEIGHT_WAIT_MS + 1, 1.5, "1000", null].map(read)).toEqual([false, false, false, false, false]);
  });

  it("FR-001: apiRangeHeights is a whole number of at least 1 (1,000), apiRangeBytes one of at least 65,536 (16,777,216)", () => {
    expect([DEFAULT_RANGE_HEIGHTS, DEFAULT_RANGE_BYTES, MIN_RANGE_BYTES]).toEqual([1_000, 16_777_216, 65_536]);
    const heights = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, apiRangeHeights: value }).success;
    expect([1, 10, 1_000, Number.MAX_SAFE_INTEGER].map(heights)).toEqual([true, true, true, true]);
    expect([0, -1, 1.5, "10"].map(heights)).toEqual([false, false, false, false]);
    const bytes = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, apiRangeBytes: value }).success;
    expect([65_536, 16_777_216, 1 << 30].map(bytes)).toEqual([true, true, true]);
    expect([65_535, 0, 65_536.5, "65536"].map(bytes)).toEqual([false, false, false, false]);
    const parsed = CORE_SCHEMA.parse({ ...REQUIRED, apiRangeHeights: 10, apiRangeBytes: 65_536 }) as Record<string, unknown>;
    expect([parsed.apiRangeHeights, parsed.apiRangeBytes]).toEqual([10, 65_536]);
  });

  it('apiCorsOrigins is "*" or a list of origins as a browser sends them in Origin, never empty', () => {
    const issues = (value: unknown) =>
      CORE_SCHEMA.safeParse({ ...REQUIRED, apiCorsOrigins: value }).error?.issues.map((issue) => [issue.path.join("."), issue.message]) ?? [];
    const good = [
      "*",
      ["https://wallet.example"],
      ["http://localhost:5173", "http://127.0.0.1:10572", "http://[::1]:8080", "https://xn--wllet-gra.example", "https://wallet.example:8443"],
      // An extension's wallet and a web view's: schemes the URL standard gives no origin of its own.
      ["chrome-extension://abcdefghijklmnop", "moz-extension://0e0a4a4c-6b1f-4f4e-9a3e-1c1c1c1c1c1c", "capacitor://localhost"],
    ];
    for (const value of good) {
      expect([value, issues(value)]).toEqual([value, []]);
    }
    const notAnOrigin =
      'expected an origin as a browser sends it in Origin: scheme://host or scheme://host:port, in lowercase, with no path, ' +
      'no trailing slash and no default port (https://wallet.example); "*" alone, not in a list, allows any origin';
    const bad = [
      "https://wallet.example/",
      "https://wallet.example/path",
      "https://wallet.example?x",
      "https://wallet.example#x",
      "https://Wallet.example",
      "HTTPS://wallet.example",
      "https://wallet.example:443",
      "http://wallet.example:80",
      "https://wället.example",
      "https://user@wallet.example",
      "https://wallet .example",
      "wallet.example",
      "https://",
      "null",
      "*",
      "",
    ];
    for (const origin of bad) expect([origin, issues([origin])]).toEqual([origin, [["apiCorsOrigins.0", notAnOrigin]]]);
    expect(issues(["https://wallet.example", "https://wallet.example/"])).toEqual([["apiCorsOrigins.1", notAnOrigin]]);
    expect(issues([])).toEqual([["apiCorsOrigins", "an empty list allows no origin: leave apiCorsOrigins out for none"]]);
    const notTheForm = 'expected "*" (any origin) or a list of origins, such as ["https://wallet.example"]';
    for (const value of ["https://wallet.example", "**", "", null, 1, { origins: [] }, [1]]) {
      expect([value, issues(value)]).toEqual([value, [["apiCorsOrigins", notTheForm]]]);
    }
    // Absent: off, and no key in the parsed settings (so /config shows nothing new).
    expect("apiCorsOrigins" in (CORE_SCHEMA.parse(REQUIRED) as object)).toBe(false);
    expect((CORE_SCHEMA.parse({ ...REQUIRED, apiCorsOrigins: ["capacitor://localhost"] }) as { apiCorsOrigins: unknown }).apiCorsOrigins).toEqual([
      "capacitor://localhost",
    ]);
  });

  it("ledgerRootInterval is a whole number of at least 1 (1: every height's root compared), 600 unless given", () => {
    const interval = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, ledgerRootInterval: value });
    expect(interval(1).success).toBe(true);
    expect(interval(10_000_000).success).toBe(true);
    for (const value of [0, -1, 1.5, "600", null]) expect(interval(value).success, String(value)).toBe(false);
    expect((CORE_SCHEMA.parse(REQUIRED) as { ledgerRootInterval: number }).ledgerRootInterval).toBe(600);
  });

  it("nodeBatchBlocks is a whole number of at least 1 (1: every call in a frame of its own), 8 unless given", () => {
    const blocks = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, nodeBatchBlocks: value });
    expect(blocks(1).success).toBe(true);
    expect(blocks(64).success).toBe(true);
    for (const value of [0, -1, 1.5, "8", null]) expect(blocks(value).success, String(value)).toBe(false);
    expect((CORE_SCHEMA.parse(REQUIRED) as { nodeBatchBlocks: number }).nodeBatchBlocks).toBe(8);
    // The node client's batch: room for each block's calls (hash, block, events, root); 1 sends no batch.
    expect([1, 2, 8, 16].map(nodeBatchSizeOf)).toEqual([1, 8, 32, 64]);
    expect(nodeBatchSizeOf(undefined)).toBe(1);
  });

  it("reclamationCache: keys a whole number from 0 (0: no copy), verify a boolean, each defaulted alone, nothing else", () => {
    const cache = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, reclamationCache: value }).success;
    expect([{}, { keys: 0 }, { keys: 1, verify: true }, { verify: false }, { keys: 2 ** 53 - 1 }].map(cache)).toEqual([true, true, true, true, true]);
    expect([{ keys: -1 }, { keys: 1.5 }, { keys: "100000" }, { verify: "yes" }, { verify: 1 }, { size: 1 }, 100_000, null].map(cache)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    const parsed = (value: unknown) => (CORE_SCHEMA.parse({ ...REQUIRED, reclamationCache: value }) as { reclamationCache: unknown }).reclamationCache;
    expect([parsed({ verify: true }), parsed({ keys: 30 })]).toEqual([
      { keys: 100_000, verify: true },
      { keys: 30, verify: false },
    ]);
  });

  it("ledgerNodeCacheBytes: a whole number from 0 (0: no node kept)", () => {
    const cache = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, ledgerNodeCacheBytes: value }).success;
    expect([0, 1, 64 * 1024 * 1024, 2 ** 53 - 1].map(cache)).toEqual([true, true, true, true]);
    expect([-1, 1.5, "0", null].map(cache)).toEqual([false, false, false, false]);
  });

  it("accepts every field of the table, given", () => {
    expect(
      CORE_SCHEMA.safeParse({
        network: "custom",
        genesisHash: `0x${"ab".repeat(32)}`,
        ledgerTable: {
          rows: [{ specVersionMin: 0, specVersionMax: 1_999_999, ledger: "v8" }],
          pins: [{ height: 1_774_492, hash: `0x${"38".repeat(32)}`, specVersion: 1_000_000 }],
        },
        ledgerSources: { v8: "vendored", v9: "released", v10: "vendored" },
        sweep: "off",
        retainStates: 4,
        database: { kind: "postgres", host: "db", port: 5432, user: "indexer", password: "p", name: "umbradb", ssl: "require" },
        node: "wss://node.example:443",
        listen: { api: "0.0.0.0:8080", admin: "[::1]:8081" },
        tipCap: 1,
        prefetchWindow: 0,
        backoffCeilingMs: 1,
        backupAtStop: "/backups/at-stop.dump",
        backupOnSignal: "/backups/on-signal.dump",
        livenessTimeoutMs: 1,
        apiReadTimeoutMs: 1,
        apiNextHeightWaitMs: 0,
        apiCorsOrigins: ["https://wallet.example"],
        slowBlockMs: 1,
        followingThreshold: 0,
        readinessLag: 10,
        fullPageWritesOffAllowed: true,
        developmentOptIn: true,
        reclamationCache: { keys: 0, verify: true },
        ledgerNodeCacheBytes: 0,
      }).error,
    ).toBeUndefined();
  });

  it("takes the database as parts, never a connection string, and the node as ws:// or wss://", () => {
    const database = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, database: value }).success;
    const postgres = { kind: "postgres", host: "h", user: "u", name: "db" };
    expect(
      [
        postgres,
        { ...postgres, port: 6543, password: "p", ssl: "verify-full" },
        { kind: "pglite", memory: true },
        { kind: "pglite", path: "./data" },
      ].map(database),
    ).toEqual([true, true, true, true]);
    expect(
      [
        "postgres://h/db",
        "postgresql://u:p@h1,h2/db",
        "pglite:memory",
        "pglite:./data",
        { kind: "pglite", path: "" },
        { kind: "pglite" },
        { ...postgres, port: 0 },
        { ...postgres, ssl: "prefer" },
        { ...postgres, host: "" },
        "",
      ].map(database),
    ).toEqual([false, false, false, false, false, false, false, false, false, false]);
    const node = (value: string) => CORE_SCHEMA.safeParse({ ...REQUIRED, node: value }).success;
    expect(["ws://n:9944", "wss://n", "ws://", "http://n:9944"].map(node)).toEqual([true, true, false, false]);
  });

  it("takes addresses as host:port, the port from 0 to 65535", () => {
    const address = (api: string) => CORE_SCHEMA.safeParse({ ...REQUIRED, listen: { api } }).success;
    expect(["0.0.0.0:0", "localhost:65535", "[::]:8080", "db.internal:5432"].map(address)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(["8080", ":8080", "host:", "host:65536", "host:123456", "a b:1", "host:-1", "[::]"].map(address)).toEqual(
      Array(8).fill(false),
    );
  });

  it("takes integers from 0, and a whole number only", () => {
    const retain = (value: unknown) => CORE_SCHEMA.safeParse({ ...REQUIRED, retainStates: value }).success;
    expect([0, 1, Number.MAX_SAFE_INTEGER].map(retain)).toEqual([true, true, true]);
    expect([-1, 0.5, "1"].map(retain)).toEqual([false, false, false]);
  });

  it("takes text that is not empty", () => {
    expect(CORE_SCHEMA.safeParse({ ...REQUIRED, backupAtStop: "" }).success).toBe(false);
    expect(CORE_SCHEMA.safeParse({ ...REQUIRED, backupOnSignal: "" }).success).toBe(false);
  });

  it("requires genesisHash with a custom network and refuses it otherwise", () => {
    const hash = `0x${"ab".repeat(32)}`;
    {
      const [schema, required] = [CORE_SCHEMA, REQUIRED] as const;
      // A custom network also sets its own ledger table: given here, so only the genesis rule reports.
      const ledgerTable = { rows: [{ specVersionMin: 0, specVersionMax: 4_294_967_295, ledger: "v8" }] };
      const paths = (settings: Record<string, unknown>) =>
        (schema.safeParse({ ...required, ...settings }).error?.issues ?? []).map((issue) => issue.path);
      expect(paths({ network: "custom", ledgerTable })).toEqual([["genesisHash"]]);
      expect(paths({ network: "preprod", genesisHash: hash })).toEqual([["genesisHash"]]);
      expect(paths({ network: "custom", genesisHash: hash, ledgerTable })).toEqual([]);
      // undeployed, the local network: its genesis is its node's, and its table is built in.
      expect(paths({ network: "undeployed" })).toEqual([]);
      expect(paths({ network: "undeployed", genesisHash: hash })).toEqual([["genesisHash"]]);
    }
  });

  it("refuses an unknown field at the top and inside a setting (strict objects)", () => {
    expect(CORE_SCHEMA.safeParse({ ...REQUIRED, extra: 1 }).success).toBe(false);
    expect(CORE_SCHEMA.safeParse({ ...REQUIRED, listen: { admin: "0.0.0.0:8081", x: 1 } }).success).toBe(false);
  });
});

describe("byte values are 0x-prefixed lowercase hex strings", () => {
  it("bytes: an even number of lowercase digits after 0x", () => {
    const bytes = hexBytes();
    expect(["0x", "0x00", "0xab01"].map((v) => bytes.safeParse(v).success)).toEqual([true, true, true]);
    expect(["", "00", "0x0", "0xAB", "0Xab", "0xg0", " 0x00"].map((v) => bytes.safeParse(v).success)).toEqual(
      Array(7).fill(false),
    );
    expect(HEX_BYTES.test("0xab")).toBe(true);
  });

  it("a hash: 32 bytes, 64 lowercase digits after 0x", () => {
    const hash = hashHex();
    expect(hash.safeParse(`0x${"0f".repeat(32)}`).success).toBe(true);
    expect([`0x${"0f".repeat(31)}`, `0x${"0f".repeat(33)}`, `0x${"0F".repeat(32)}`].map((v) => hash.safeParse(v).success)).toEqual(
      [false, false, false],
    );
    expect(HASH_HEX.test(`0x${"ab".repeat(32)}`)).toBe(true);
  });

  it("the core version: { umbradb, ledgers }, each package's sha256 a hash", () => {
    expect(CORE_VERSION_SCHEMA.safeParse(buildCoreVersion()).success).toBe(true);
    const version = (sha256: string, rest: Record<string, unknown> = {}) => ({
      umbradb: "0.9.4",
      ledgers: [{ ledger: "v9", versionName: "ledger-9", packages: [{ name: "p", version: "9.0.0", sha256 }] }],
      ...rest,
    });
    expect(CORE_VERSION_SCHEMA.safeParse(version(`0x${"ab".repeat(32)}`)).success).toBe(true);
    expect(CORE_VERSION_SCHEMA.safeParse(version("0xab")).success).toBe(false);
    expect(CORE_VERSION_SCHEMA.safeParse(version(`0x${"ab".repeat(32)}`, { umbradb: "0.9" })).success).toBe(false);
    expect(CORE_VERSION_SCHEMA.safeParse(version(`0x${"ab".repeat(32)}`, { extra: 1 })).success).toBe(false);
  });
});

/** `T` with every property and array read-only, at every depth (the builders' types are read-only; zod's are not). */
type DeepReadonly<T> = T extends readonly (infer E)[]
  ? readonly DeepReadonly<E>[]
  : T extends object
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

describe("the builders' type and the schema say the same", () => {
  it("CoreSettings is the schema's input", () => {
    expectTypeOf<DeepReadonly<z.input<typeof CORE_SCHEMA>>>().toEqualTypeOf<DeepReadonly<CoreSettings>>();
  });
});
