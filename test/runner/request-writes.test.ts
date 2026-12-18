import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Database, Transaction } from "../../src/db/api.js";
import { requestWriter } from "../../src/db/request-writes.js";
import { planSchemas } from "../../src/db/roles.js";
import { startUmbraDB, type UmbraDBHandle } from "../../src/library/start-umbradb.js";
import { defineModule } from "../../src/modules/declaration.js";
import { defineArea } from "../../src/modules/area.js";
import { defineRoute, RouteError } from "../../src/modules/route.js";
import { InMemoryBlockSource } from "../../src/runner/in-memory-source.js";
import { cursorReaches, libraryData } from "../library/library-fixtures.js";
import { PROCESS_BACKENDS } from "./process-backends.js";

/** What API handlers queue to write (`RequestWrites`), through a running process and in `requestWriter` alone. */

/** Module `notes`'s area, named as the module, so its paths and ids are as before areas. */
const AREA = defineArea({ name: "notes" });

const KEEP = "INSERT INTO notes.kept (id, text) VALUES ($1, $2)";
const note = z.object({ id: z.string(), text: z.string() });
const saved = z.strictObject({ saved: z.boolean() });

/** A module with a table requests write (`kept`) and one only blocks may (`blocks`). */
const NOTES = defineModule({
  id: "notes",
  version: "1.0.0",
  requires: ["block-header"],
  provides: [
    { name: "notes-kept", lifetimes: ["table"], table: { schema: "notes", tables: ["kept"], kind: "mutable", deterministic: false } },
    { name: "notes-blocks", lifetimes: ["table"], table: { schema: "notes", tables: ["blocks"], kind: "mutable" } },
  ],
  startsMidChain: true,
  configSchema: z.object({}),
  migrations: [
    { id: "001", sql: "CREATE TABLE notes.kept (id text PRIMARY KEY, text text NOT NULL); CREATE TABLE notes.blocks (height bigint PRIMARY KEY)" },
  ],
  points: {
    async "on-db-write"(_p, b, w) {
      await w.execute("INSERT INTO notes.blocks (height) VALUES ($1)", [b.height]);
    },
    async "on-start-api"(_p, api) {
      const route = (name: string, handle: (input: z.output<typeof note>, queueWrite: (sql: string, params?: readonly unknown[]) => void) => void) =>
        api.route(
          defineRoute({
            area: AREA,
            name,
            http: { method: "POST", path: `/${name}` },
            input: note,
            output: saved,
            async handle(input, { queueWrite }) {
              handle(input, queueWrite);
              return { saved: true };
            },
          }),
        );
      route("keep", ({ id, text }, queueWrite) => queueWrite(KEEP, [id, text]));
      route("refuse", ({ id, text }, queueWrite) => {
        queueWrite(KEEP, [id, text]);
        throw new RouteError("failed-precondition", "refused", "not this one");
      });
      route("deterministic", ({ id, text }, queueWrite) => {
        queueWrite(KEEP, [id, text]);
        queueWrite("INSERT INTO notes.blocks (height) VALUES (1000)");
      });
      route("slow", ({ id, text }, queueWrite) => {
        queueWrite(KEEP, [id, text]);
        queueWrite("SELECT pg_sleep(60)");
      });
      api.http("POST", "/notes/raw", async ({ body }, _read, { queueWrite }) => {
        const { id, text } = note.parse(body);
        queueWrite(KEEP, [id, text]);
        return { status: 204, body: undefined };
      });
      api.http("GET", "/notes/all", async (_req, read) => ({
        status: 200,
        body: {
          kept: (await read.query("SELECT id FROM notes.kept ORDER BY id")).map((row) => row.id),
          blocks: (await read.query("SELECT height FROM notes.blocks ORDER BY height")).map((row) => Number(row.height)),
        },
      }));
    },
  },
});

describe.each(PROCESS_BACKENDS)("a request's writes on $name", (backend) => {
  const source = new InMemoryBlockSource({ head: 2n });
  let handle: UmbraDBHandle;

  const call = async (method: string, path: string, body?: unknown) => {
    const { createServer } = await import("node:http");
    const server = createServer((request, response) => handle.api.http(request, response));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const answer = await fetch(`http://127.0.0.1:${port}/notes/${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      });
      const text = await answer.text();
      return { status: answer.status, json: text === "" ? null : JSON.parse(text) };
    } finally {
      server.close();
    }
  };
  const kept = async () => (await call("GET", "all")).json.kept;

  beforeAll(async () => {
    await backend.start();
    const { setting } = await backend.database();
    handle = startUmbraDB({ config: { data: libraryData(setting, [NOTES], { apiReadTimeoutMs: 1_000 }) }, modules: [NOTES], source });
    await handle.started;
    await cursorReaches(handle, 2n);
  }, 240_000);
  afterAll(async () => {
    await handle?.stop();
    await handle?.closed;
    await backend.stop();
  }, 60_000);

  it("commits them before the answer, with no new block, for a route and a raw handler", async () => {
    expect(await call("POST", "keep", { id: "a", text: "1" })).toEqual({ status: 200, json: { saved: true } });
    expect(await kept()).toEqual(["a"]);
    expect((await call("POST", "raw", { id: "b", text: "2" })).status).toBe(204);
    expect(await kept()).toEqual(["a", "b"]);
  });

  it("writes nothing for a refused request, or when a statement fails", async () => {
    const before = await kept();
    expect((await call("POST", "refuse", { id: "c", text: "3" })).json.error.code).toBe("refused");
    expect(await call("POST", "keep", { id: "a", text: "again" })).toMatchObject({ status: 500, json: { error: { code: "internal-error" } } });
    expect(await kept()).toEqual(before);
  });

  it("rolls back a request that writes a deterministic table, and the next block commits", async () => {
    const before = (await call("GET", "all")).json;
    expect((await call("POST", "deterministic", { id: "d", text: "4" })).status).toBe(500);
    expect((await call("GET", "all")).json).toEqual(before);
    const next = source.head + 1n;
    source.finalize(next);
    await cursorReaches(handle, next);
    expect((await call("GET", "all")).json.blocks).toEqual([...before.blocks, Number(next)]);
  });

  it.runIf(backend.kind === "postgres")("ends a statement that runs past apiReadTimeoutMs, and the writer goes on", async () => {
    const before = await kept();
    expect(await call("POST", "slow", { id: "e", text: "5" })).toMatchObject({ status: 504, json: { error: { code: "query-timeout" } } });
    expect(await kept()).toEqual(before);
    expect((await call("POST", "keep", { id: "f", text: "6" })).status).toBe(200);
  });
});

describe("requestWriter", () => {
  it("gives up on a writer that stays busy, and writes nothing once its turn comes", async () => {
    const sent: string[] = [];
    const tx = {
      query: async () => [],
      execute: async (sql: string) => {
        sent.push(sql);
        return 0;
      },
    } as unknown as Transaction;
    let turn = () => {};
    const busy = new Promise<void>((resolve) => {
      turn = resolve;
    });
    let ran: Promise<unknown> | undefined;
    const db: Pick<Database, "transaction"> = {
      transaction: (body) => {
        const run = busy.then(() => body(tx));
        ran = run.catch((error: unknown) => error);
        return run;
      },
    };
    const plan = planSchemas([{ id: "notes", requires: [], provides: [], migrations: [] }]);
    await expect(requestWriter(db, plan, 20)("notes", [{ sql: KEEP, params: ["a", "1"] }])).rejects.toMatchObject({ code: "query-timeout" });
    turn();
    expect(await ran).toMatchObject({ code: "query-timeout" });
    expect(sent).toEqual([]);
  });
});
