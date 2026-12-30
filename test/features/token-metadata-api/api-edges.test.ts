import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeCursor } from "../../../src/features/token-metadata-api/handlers.js";
import { tokenColor } from "../../../src/features/token-metadata/color.js";
import { servedIdentities } from "../token-metadata/served-state.js";
import { commonRecords } from "../../../src/features/token-metadata/codec/index.js";
import type { ReadHandle } from "../../../src/db/api.js";
import { PROCESS_BACKENDS, type ProcessBackend, type ProcessDatabase } from "../../runner/process-backends.js";
import { type ApiHandler, blockLogs, contract, domain, eventData, readStopped, runTo, tokensHandler, tokensParams } from "../token-metadata/harness.js";

/**
 * The API's edges no chain of the harness reaches, on PostgreSQL 18 and PGlite: rows written straight into a stopped
 * database — a type-4 value that is not UTF-8
 * (which the codec never accepts; it shows the text view following the bytes), two symbol groups on one contract —
 * answered through the route as the module registers it and the core binds it to HTTP; cursors of the right shape but another contract or
 * kind, and ones that are no cursor; a read that fails (not the handler's own error) passed on to the module API; and
 * the served field (`fieldOf`) without a `usable` answer.
 */

const S = 5_000;
const A = contract(0xa5);
/** Bytes as SQL writes them (`raw`) and as the route takes and gives them (`hex`: `0x` and lowercase hex). */
const raw = (b: Uint8Array) => Buffer.from(b).toString("hex");
const hex = (b: Uint8Array) => `0x${raw(b)}`;
type Json = any;
type Handler = ApiHandler;

describe.each(PROCESS_BACKENDS)("the API's edges on $name", (backend: ProcessBackend) => {
  let db: ProcessDatabase;
  let handler: Handler;
  /** Answers `body` through the handler at the stopped database's cursor. */
  const tokens = (body: unknown): Promise<{ status: number; json: Json }> =>
    readStopped(db, async (read) => {
      const got = await handler({ params: tokensParams(body as object), body: undefined }, read, { queueWrite: () => {} });
      return { status: got.status, json: JSON.parse(got.body as string) };
    });

  beforeAll(async () => {
    handler = await tokensHandler();
    await backend.start();
    db = await backend.database();
    const logs = new Map([
      [
        BigInt(S + 1),
        blockLogs(
          [0, A, eventData(domain(1), 1, commonRecords({ name: "One", symbol: "AG", decimals: 0 }))],
          [0, A, eventData(domain(2), 1, commonRecords({ name: "Two", symbol: "AG", decimals: 0 }))],
          [1, A, eventData(domain(3), 1, commonRecords({ name: "Three", symbol: "ZZ", decimals: 0 }))],
          [1, A, eventData(domain(4), 1, commonRecords({ name: "Four", symbol: "ZZ", decimals: 0 }))],
        ),
      ],
    ]);
    await runTo(db, { start: S, head: S + 2, logs });
    await db.query(
      `INSERT INTO token_metadata.fields (token_id, kind, key, val_type, value, uint_value, usable, set_height, set_tx, set_event, set_record)
       VALUES ('\\x${raw(tokenColor(domain(1), A))}'::bytea, 1, convert_to('image', 'UTF8'), 4, '\\xff00ff'::bytea, NULL, false, ${S + 1}, 0, 0, 9)`,
    );
  }, 240_000);
  afterAll(() => backend.stop(), 60_000);

  it("a type-4 value that is not UTF-8 is served as hex only, with no text view", async () => {
    // The codec rejects a type-4 value that is not an RFC 3986 URI, so no chain stores this row; written here, it shows
    // the field's text view following the bytes. The row is not usable, so `common.image` is null.
    const [token] = (await tokens({ contract: hex(A), domainSep: hex(domain(1)), kind: 1 })).json.items;
    const image = token.fields.find((f: Json) => f.key.utf8 === "image");
    expect(image).toMatchObject({ valType: 4, valTypeName: "uri", value: { hex: "0xff00ff" }, usable: false });
    expect(image.value.text).toBeUndefined();
    expect(token.common.image).toBeNull();
  }, 60_000);

  it("each token of a contract carries its own group, by symbol bytes", async () => {
    const got = await tokens({ contract: hex(A) });
    expect(got.json.items.map((t: Json) => [t.domainSep.slice(-2), t.group.symbol.utf8, t.group.memberCount])).toEqual([
      ["01", "AG", 2],
      ["02", "AG", 2],
      ["03", "ZZ", 2],
      ["04", "ZZ", 2],
    ]);
  }, 60_000);

  it("a contract's pages continue through their cursor; a cursor of another contract, kind or shape is refused", async () => {
    const first = await tokens({ contract: hex(A), limit: 2 });
    const second = await tokens({ contract: hex(A), limit: 2, cursor: first.json.nextCursor });
    const all = await tokens({ contract: hex(A) });
    expect([...first.json.items, ...second.json.items]).toEqual(all.json.items);
    expect(second.json.nextCursor).toBeNull();
    const refused = [
      encodeCursor({ c: hex(contract(0xb0)), k: [hex(domain(1)), 1] }),
      Buffer.from(JSON.stringify({ c: hex(A), k: [hex(domain(1)), 4] })).toString("base64url"),
      Buffer.from(JSON.stringify({ c: hex(A), k: ["zz", 1] })).toString("base64url"),
      Buffer.from(JSON.stringify({ c: raw(A), k: [raw(domain(1)), 1] })).toString("base64url"),
      Buffer.from(JSON.stringify({ c: hex(A), k: [hex(domain(1)), 1], extra: 1 })).toString("base64url"),
      Buffer.from("not json").toString("base64url"),
      "abc",
    ];
    for (const cursor of refused) expect([cursor, (await tokens({ contract: hex(A), cursor })).status]).toEqual([cursor, 400]);
  }, 60_000);

  it("a cursor of the list of every token holds a position its columns can: any other is refused", async () => {
    const cursor = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const status = async (value: unknown) => (await tokens({ cursor: cursor(value) })).status;
    expect(await status({ u: [String(2n ** 63n - 1n), 2 ** 31 - 1, 2 ** 31 - 1] })).toBe(200);
    expect(await status({ u: [String(2n ** 63n), 0, 0] })).toBe(400);
    expect(await status({ u: ["1", 2 ** 31, 0] })).toBe(400);
    expect(await status({ u: ["1", 0, -1] })).toBe(400);
    expect(await status({ a: [hex(A), hex(domain(1)), 1] })).toBe(400);
  }, 60_000);

  it("a read that fails is passed on (the module API answers it 500), never answered as the handler's own error", async () => {
    const failing: ReadHandle = {
      height: 5n,
      query: async (sql: string) => {
        if (sql.includes("core_block_commit")) return [{ hash: new Uint8Array(32) }];
        throw new Error("the database went away");
      },
    };
    await expect(handler({ params: { contract: hex(A) }, body: undefined }, failing, { queueWrite: () => {} })).rejects.toThrow("the database went away");
  });
});

describe("the served fields (fieldOf)", () => {
  it("serve a field with no usable answer without one, and a type-2 value with its integer", async () => {
    const row = (key: string, valType: number, usable: boolean | null, uint: string | null) => ({
      contract_address: new Uint8Array(32),
      domain_sep: new Uint8Array(32),
      kind: 3,
      key: new TextEncoder().encode(key),
      val_type: valType,
      value: Uint8Array.of(6),
      uint_value: uint,
      usable,
      set_height: "1",
      set_tx: 0,
      set_event: 0,
      set_record: 0,
    });
    const [identity] = await servedIdentities({ query: async () => [row("custom", 0, null, null), row("decimals", 2, true, "6")] }, "n");
    const custom = identity!.fields.get(Buffer.from("custom").toString("hex"))!;
    expect("usable" in custom).toBe(false);
    expect(identity!.fields.get(Buffer.from("decimals").toString("hex"))).toMatchObject({ usable: true, integer: 6n });
  });
});
