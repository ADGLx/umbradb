import { describe, expect, it } from "vitest";
import { pgDumpChildEnvironment } from "../../src/backup/backup.js";
import { databaseText, isMemoryDatabase } from "../../src/config/database-parts.js";
import { REDACTED, redactor, secretStrings } from "../../src/config/redact.js";

/**
 * Unit cases for the database configuration, found by a mutation pass:
 * - `pg_dump`'s environment: each of the caller's libpq connection variables is replaced or dropped, and the password
 *   and the system's roots are set only when they apply;
 * - the memory database and an IPv6 host, as the log names them;
 * - a `password` part next to a null one.
 */

const LIBPQ = ["PGHOST", "PGHOSTADDR", "PGPORT", "PGUSER", "PGDATABASE", "PGPASSWORD", "PGPASSFILE", "PGSERVICE",
  "PGSERVICEFILE", "PGSSLMODE", "PGSSLROOTCERT", "PGREQUIRESSL", "PGSSLCERT", "PGSSLKEY"];

describe("pg_dump's environment", () => {
  const caller = { ...Object.fromEntries(LIBPQ.map((name) => [name, `caller-${name}`])), PATH: "/bin", UNSET: undefined };
  const connection = { host: "db.internal", port: 5433, user: "umbradb", name: "indexer", ssl: "require" as const };

  it("drops every libpq connection variable of the caller's, and sets only the parts'", () => {
    // Strictly: a variable present with no value would reach pg_dump's environment too.
    expect(pgDumpChildEnvironment(caller, connection)).toStrictEqual({
      PATH: "/bin",
      PGHOST: "db.internal",
      PGPORT: "5433",
      PGUSER: "umbradb",
      PGDATABASE: "indexer",
      PGSSLMODE: "require",
      PGAPPNAME: "umbradb-backup",
    });
  });

  it("adds the password when the parts hold one, and the system's roots for verify-full only", () => {
    const full = pgDumpChildEnvironment({}, { ...connection, password: "secret", ssl: "verify-full" });
    expect(full).toMatchObject({ PGPASSWORD: "secret", PGSSLMODE: "verify-full", PGSSLROOTCERT: "system" });
    expect(Object.keys(pgDumpChildEnvironment({}, { ...connection, ssl: "disable" }))).not.toContain("PGSSLROOTCERT");
  });
});

describe("database parts as the log names them", () => {
  it("tells a memory database, and brackets an IPv6 host", () => {
    expect(isMemoryDatabase({ kind: "pglite", memory: true })).toBe(true);
    expect(isMemoryDatabase({ kind: "pglite", path: "data" })).toBe(false);
    expect(isMemoryDatabase({ kind: "postgres", host: "h", port: 1, user: "u", name: "n", ssl: "disable" } as never)).toBe(false);
    expect(databaseText({ kind: "postgres", host: "::1", port: 5432, user: "u", name: "n", ssl: "disable" } as never)).toBe(
      "postgres u@[::1]:5432/n (ssl disable)",
    );
  });
});

describe("password parts beside null values", () => {
  it("finds and redacts the password of an operational field holding null and lists", () => {
    const settings = { database: { password: "p1", cert: null, replicas: [{ password: "p2" }, null, 3] } };
    expect(secretStrings(settings, { database: "operational" })).toEqual(["p1", "p2"]);
    expect(redactor([]).settings(settings, { database: "operational" })).toEqual({
      database: { password: REDACTED, cert: null, replicas: [{ password: REDACTED }, null, 3] },
    });
  });
});
