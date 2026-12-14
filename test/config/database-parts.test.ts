import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_SCHEMA, databaseSetting } from "../../src/config/core-settings.js";
import { databaseText, defaultSsl } from "../../src/config/database-parts.js";
import { coreEntry } from "../../src/config/entries.js";
import { configRedactor, REDACTED } from "../../src/config/redact.js";
import { fieldKinds, validateConfig } from "../../src/config/validate.js";
import { UmbraError } from "../../src/db/errors.js";
import { CORE_SETTINGS } from "./config-fixtures.js";
import { input } from "./validate-fixtures.js";

/**
 * The schema half of the database-as-parts tests, and the `ssl` defaults:
 * - the `database` setting is parts: PostgreSQL's `{ kind, host, port, user, password, name, ssl }`, or PGlite's
 *   `{ kind, path }` or `{ kind, memory: true }`;
 * - a connection string in it is refused by its schema, with its path;
 * - `ssl` defaults to `disable` for a loopback host or a socket directory, and to `require` for another host;
 * - only `password` is secret; the other parts are shown.
 *
 * The committed negative control is the last `describe`: a `database` schema that also takes a URL (as the setting
 * did before it was split into parts) fails {@link connectionStringProblems}.
 */

/** The connection strings the setting took before it was split into parts, and others a hand may write. */
const CONNECTION_STRINGS = [
  "postgres://umbradb:hunter2@db.internal:5432/indexer",
  "postgresql://db.internal/indexer?sslmode=require",
  "pglite:memory",
  "pglite:data/preview",
  "host=db.internal dbname=indexer",
];

/**
 * What is wrong with `schema` (a `database` setting's schema), for a setting given only as parts: each connection string
 * it accepts, and each refusal whose path is not the field's own or whose message does not say a connection string is
 * refused.
 */
function connectionStringProblems(schema: z.ZodType): string[] {
  const problems: string[] = [];
  const field = z.strictObject({ database: schema });
  for (const text of CONNECTION_STRINGS) {
    const parsed = field.safeParse({ database: text });
    if (parsed.success) {
      problems.push(`accepted ${text}`);
      continue;
    }
    const [issue] = parsed.error.issues;
    if (JSON.stringify(issue?.path) !== '["database"]') problems.push(`${text}: refused at ${JSON.stringify(issue?.path)}`);
    if (!/connection string/.test(issue?.message ?? "")) problems.push(`${text}: refused as ${issue?.message}`);
  }
  return problems;
}

/** A PostgreSQL database's parts on `host`, with a password. */
const postgresOn = (host: string, rest: Record<string, unknown> = {}) => ({
  kind: "postgres",
  host,
  user: "umbradb",
  password: "hunter2-secret",
  name: "indexer",
  ...rest,
});

/** The findings of validating a configuration whose `core` settings are `settings`, or [] when it passes. */
function findings(settings: Record<string, unknown>) {
  try {
    validateConfig(input({ entries: [{ ...coreEntry({ start: 0, config: CORE_SETTINGS }), config: settings }] }));
    return [];
  } catch (error) {
    if (!(error instanceof UmbraError)) throw error;
    return (error.details as { findings: { path: string; message: string }[] }).findings.map(({ path, message }) => ({
      path,
      message,
    }));
  }
}

describe("database is parts, never a connection string", () => {
  it("the schema accepts each kind of parts, defaults applied", () => {
    const parse = (database: unknown) => CORE_SCHEMA.parse({ ...CORE_SETTINGS, database }).database;
    expect(parse(postgresOn("db.internal"))).toEqual({ ...postgresOn("db.internal"), port: 5432, ssl: "require" });
    expect(parse({ kind: "postgres", host: "db.internal", port: 6543, user: "u", name: "n", ssl: "verify-full" })).toEqual(
      { kind: "postgres", host: "db.internal", port: 6543, user: "u", name: "n", ssl: "verify-full" },
    );
    expect(parse({ kind: "pglite", path: "data/preview" })).toEqual({ kind: "pglite", path: "data/preview" });
    expect(parse({ kind: "pglite", memory: true })).toEqual({ kind: "pglite", memory: true });
  });

  it("a connection string in database is refused by its schema, with its path", () => {
    expect(connectionStringProblems(CORE_SCHEMA.shape.database)).toEqual([]);
    for (const text of CONNECTION_STRINGS) {
      const found = findings({ ...CORE_SETTINGS, database: text });
      expect(found.map((one) => one.path)).toEqual(["entries[0].config.database"]);
      // The message never repeats the value (its password among it).
      expect(JSON.stringify(found)).not.toContain("hunter2");
    }
  });

  it("wrong parts are refused with the part's path: a missing user, a port out of range, an unknown ssl, both PGlite forms", () => {
    const path = (database: unknown) => findings({ ...CORE_SETTINGS, database }).map((found) => found.path);
    expect(path({ kind: "postgres", host: "h", name: "n" })).toEqual(["entries[0].config.database.user"]);
    expect(path({ ...postgresOn("h"), port: 70_000 })).toEqual(["entries[0].config.database.port"]);
    expect(path({ ...postgresOn("h"), ssl: "prefer" })).toEqual(["entries[0].config.database.ssl"]);
    expect(path({ ...postgresOn("h"), url: "postgres://h/n" })).toEqual(["entries[0].config.database.url"]);
    expect(path({ kind: "pglite", path: "a", memory: true })).toEqual(["entries[0].config.database"]);
    expect(path({ kind: "pglite" })).toEqual(["entries[0].config.database"]);
    expect(path({ kind: "pglite", memory: false })).toEqual(["entries[0].config.database.memory"]);
    expect(path({ kind: "mysql", host: "h" })).toEqual(["entries[0].config.database.kind"]);
  });

  it("only the password is secret: /config shows the other parts, the log text hides the password", () => {
    expect(fieldKinds(CORE_SCHEMA).database).toBe("operational");
    const settings = { ...CORE_SETTINGS, database: postgresOn("db.internal") };
    const checked = validateConfig(input({ entries: [coreEntry({ start: 0, config: settings as never })] }));
    const [core] = checked.entries;
    const redact = configRedactor(checked);
    const shown = redact.settings(core?.settings as never, core?.kinds as never);
    expect(shown.database).toEqual({
      kind: "postgres",
      host: "db.internal",
      port: 5432,
      user: "umbradb",
      password: REDACTED,
      name: "indexer",
      ssl: "require",
    });
    const line = redact.text(`opened ${databaseText(core?.settings?.database as never)} with hunter2-secret`);
    expect(line).toBe(`opened postgres umbradb@db.internal:5432/indexer (ssl require) with ${REDACTED}`);
    expect(databaseText({ kind: "pglite", path: "data/preview" })).toBe("pglite data/preview");
    expect(databaseText({ kind: "pglite", memory: true })).toBe("pglite in memory");
  });
});

describe("ssl defaults to disable on a loopback host or socket, require on another", () => {
  it("each host's default, and an ssl given is kept", () => {
    const ssl = (host: string, given?: string) =>
      (CORE_SCHEMA.parse({ ...CORE_SETTINGS, database: postgresOn(host, given === undefined ? {} : { ssl: given }) })
        .database as { ssl: string }).ssl;
    expect(["localhost", "127.0.0.1", "::1", "/var/run/postgresql"].map((host) => ssl(host))).toEqual([
      "disable",
      "disable",
      "disable",
      "disable",
    ]);
    expect(["db.internal", "10.0.0.5", "::2", "localhost.example", "127.0.0.2"].map((host) => ssl(host))).toEqual([
      "require",
      "require",
      "require",
      "require",
      "require",
    ]);
    expect([ssl("localhost", "verify-full"), ssl("db.internal", "disable")]).toEqual(["verify-full", "disable"]);
    expect(["localhost", "/tmp", "db"].map(defaultSsl)).toEqual(["disable", "disable", "require"]);
  });
});

describe("negative control (committed): a database schema that also takes a URL", () => {
  it("fails the oracle: the URLs are accepted", () => {
    const before = z.union([z.string().regex(/^(?:postgres(?:ql)?:\/\/\S+|pglite:\S.*)$/), databaseSetting()]);
    const problems = connectionStringProblems(before);
    expect(problems).toContain("accepted postgres://umbradb:hunter2@db.internal:5432/indexer");
    expect(problems).toContain("accepted pglite:memory");
  });
});
