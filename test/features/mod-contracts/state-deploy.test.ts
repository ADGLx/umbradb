import { gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_BLOCK_COMMIT_MIGRATIONS } from "../../../src/backbone/core-block-commit/sql.js";
import { CORE_BLOCK_PARSED_MIGRATIONS } from "../../../src/backbone/core-block-parsed/sql.js";
import { ContractStateReader, type ContractStateRef } from "../../../src/backbone/core-contract-states/read.js";
import { CONTRACT_STATES_MIGRATIONS } from "../../../src/backbone/core-contract-states/sql.js";
import type { LedgerParametersAt } from "../../../src/backbone/core-ledger-parameters/core-ledger-parameters.js";
import { CORE_LEDGER_STATE_MIGRATIONS } from "../../../src/backbone/core-ledger-state/sql.js";
import type { Database, ReadHandle } from "../../../src/db/api.js";
import { blockTimeText, type StateSource } from "../../../src/features/mod-contracts/handlers.js";
import { routesOf } from "../../../src/features/mod-contracts/routes.js";
import { SentStates } from "../../../src/features/mod-contracts/sent-states.js";
import { type AfterRead, type BinaryFile, DEFAULT_RANGE_BOUNDS, type JsonAnswer, RouteError } from "../../../src/modules/route.js";
import { BACKENDS } from "../../db/backends.js";
import { outputOf } from "../../modules/route-output.js";
import type { RequestHeaders } from "../../../src/modules/declaration.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import { holdsEverySession } from "../../db/read-sessions.js";

/**
 * `mod-contracts`' `getState` and `getDeploy` over the core tables they read, on PostgreSQL and PGlite: the tables
 * created by their owners' migrations and filled with a chain of 13 blocks (0 to 12) whose ledger is 8 below 5 and 9
 * from 5 (the conversion block F), with a runtime upgrade at 10. Each route runs through its handler with its input
 * schema, and its answer is written with its output schema.
 *
 * - `getState` as JSON: the state at the committed height and at a past one, the block and its protocol version beside
 *   the state's own, the parameters at the asked height; in either form, the refusals `height-ahead`,
 *   `contract-not-found`, `ledger-8-state` (decided before any node is read), `state-too-large` (from the module's own
 *   reader and its bound) and a node that is not stored (a defect, not a refusal).
 * - `getState`'s bytes through the module API: the bytes the JSON gives, plain, compressed and by range, the two blocks
 *   in headers, the state's key as the `ETag`, a 304 that rebuilds no state, and a refusal, which is JSON.
 * - `getState` through the module API while the reader's thread is held: twenty requests that wait for it hold no
 *   database session.
 * - `getDeploy`: the deploy's block, time, transaction, outcome and segment; `contract-not-found` for an address no
 *   applied deploy created, or one created above the committed height.
 * - What the input schemas refuse.
 *
 * The states' bytes are a stand-in's (the worker thread's join is `core-contract-states`'
 * own, tested there); where the state is (`locate`) is the real reader's statement.
 */

const HEAD = 12n;
const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const blockHash = (height: bigint): Uint8Array => hash(0x80 + Number(height));
const txHash = (height: bigint, txIndex: number): Uint8Array => hash(0x20 + Number(height) * 4 + txIndex);
const timeMs = (height: bigint): bigint => 1_764_321_156_000n + height * 6_000n + (height === 7n ? 250n : 0n);

/** A contract deployed under ledger 9 at 6, touched at 8 and 11. */
const C1 = hash(0xc1);
/** A contract deployed under ledger 8 at 2, converted at F (5). */
const C2 = hash(0xc2);
/** A contract deployed at 7 in a partially successful transaction, in its segment 1. */
const C3 = hash(0xc3);
/** A contract deployed at 12, the head. */
const C4 = hash(0xc4);
/** A contract whose state at 9 has a node of 64 bytes, and at 10 a root that is not stored. */
const C5 = hash(0xc5);

const SPEC_V8 = 1_000_000;
const SPEC_F = 2_001_100;
const SPEC_UP = 2_001_200;
/** The spec version in force at a height. */
const specAt = (height: bigint): number => (height < 5n ? SPEC_V8 : height < 10n ? SPEC_F : SPEC_UP);
const stateKey = (contract: Uint8Array, height: bigint): Uint8Array => hash(contract[0]! ^ Number(height));

const STATE_ROWS: readonly (readonly [Uint8Array, bigint])[] = [
  [C2, 2n], [C2, 5n], [C1, 6n], [C3, 7n], [C1, 8n], [C5, 9n], [C5, 10n], [C1, 11n], [C4, 12n],
];
const DEPLOYS: readonly { contract: Uint8Array; height: bigint; txIndex: number; segment: number; outcome: string }[] = [
  { contract: C2, height: 2n, txIndex: 0, segment: 0, outcome: "success" },
  { contract: C1, height: 6n, txIndex: 1, segment: 0, outcome: "success" },
  { contract: C3, height: 7n, txIndex: 0, segment: 1, outcome: "partial" },
  { contract: C4, height: 12n, txIndex: 0, segment: 0, outcome: "success" },
];

const sql = (migrations: readonly { sql: string }[]) => (migrations[0] as { sql: string }).sql;
const SCHEMA = `CREATE SCHEMA core_block_commit;
${sql(CORE_BLOCK_COMMIT_MIGRATIONS)}
CREATE SCHEMA core_block_parsed;
${sql(CORE_BLOCK_PARSED_MIGRATIONS)}
CREATE SCHEMA core_ledger_state;
${sql(CORE_LEDGER_STATE_MIGRATIONS)}
CREATE SCHEMA core_contract_states;
${sql(CONTRACT_STATES_MIGRATIONS)}`;

/** The chain's rows, written in one transaction. */
async function writeChain(db: Database): Promise<void> {
  await db.transaction(async (tx) => {
    for (let height = 0n; height <= HEAD; height++) {
      await tx.execute(
        "INSERT INTO core_block_commit.blocks (height, hash, block_time) VALUES ($1, $2, timestamptz 'epoch' + ($3::bigint::text || ' milliseconds')::interval)",
        [height, blockHash(height), timeMs(height)],
      );
      for (let txIndex = 0; txIndex < 2; txIndex++) {
        const outcome = DEPLOYS.find((d) => d.height === height && d.txIndex === txIndex)?.outcome ?? "success";
        await tx.execute(
          "INSERT INTO core_block_parsed.transactions (height, tx_index, size, event_index, phase_index, tx_hash, kind, outcome) VALUES ($1, $2, 100, $3, $4, $5, 'regular', $6)",
          [height, txIndex, height === 0n ? null : txIndex, height === 0n ? null : txIndex, txHash(height, txIndex), outcome],
        );
      }
    }
    for (const [height, spec, ledger] of [[0n, SPEC_V8, "v8"], [5n, SPEC_F, "v9"], [10n, SPEC_UP, "v9"]] as const) {
      await tx.execute("INSERT INTO core_block_commit.runtimes (height, spec_version, ledger_version) VALUES ($1, $2, $3)", [height, spec, ledger]);
    }
    for (const [contract, height] of STATE_ROWS) {
      await tx.execute("INSERT INTO core_contract_states.states (contract_address, height, state_key, zswap_state_key) VALUES ($1, $2, $3, $4)", [
        contract, height, stateKey(contract, height), hash(0x01),
      ]);
    }
    for (const d of DEPLOYS) {
      await tx.execute(
        "INSERT INTO core_ledger_state.contract_deploys (height, tx_index, event_index, logical_segment, physical_segment, contract_address) VALUES ($1, $2, 0, $3, $3, $4)",
        [d.height, d.txIndex, d.segment, d.contract],
      );
    }
    // C5's state at 9: one node of 64 bytes of data and an empty child list (its length, 0). Its state at 10 has no stored node.
    await tx.execute("INSERT INTO core_ledger_state.nodes (node_key, data, children) VALUES ($1, $2, $3)", [stateKey(C5, 9n), new Uint8Array(64).fill(7), new Uint8Array(1)]);
  });
}

/** The parameters stand-in: one byte, the height, at every height of the chain. */
const parametersAt = async (height: bigint): Promise<LedgerParametersAt | null> =>
  height <= HEAD ? ({ height, parameters: Uint8Array.of(0x6d, Number(height)) } as unknown as LedgerParametersAt) : null;

/** The state's bytes stand-in: the contract's first byte and the height recorded at. */
const stateBytes = (ref: ContractStateRef): Uint8Array => Uint8Array.of(0x6d, Number(ref.height));

/** `getStateFields` has its own tests (`./state-fields.test.ts`): no route here reads single fields. */
const fields: StateSource["fields"] = () => Promise.reject(new Error("no route of these tests reads fields"));

/** A state source whose `locate` is `reader`'s and whose `bytes` are the stand-in's, counting the states asked for. */
function sourceOf(reader: ContractStateReader): StateSource & { loads: ContractStateRef[] } {
  const loads: ContractStateRef[] = [];
  return {
    loads,
    fields,
    locate: (read: ReadHandle, address: Uint8Array, height: bigint) => reader.locate(read, address, height),
    bytes: async (ref: ContractStateRef) => {
      loads.push(ref);
      return { bytes: stateBytes(ref), gzip: false };
    },
  };
}

/** `reader`'s states over `db`, as the module gives them to its routes. */
const statesOf = (reader: ContractStateReader, db: Database): StateSource => {
  const sent = new SentStates(1_000_000, (ref, signal) => reader.rebuild(db, ref, signal));
  return { fields, locate: (read, address, height) => reader.locate(read, address, height), bytes: (ref, gzip, signal) => sent.bytes(ref, gzip, signal) };
};

describe("a block's time in a deploy", () => {
  it("is RFC 3339 in UTC, with milliseconds only when it has any", () => {
    expect(blockTimeText(1_764_321_156_000n)).toBe("2025-11-28T09:12:36Z");
    expect(blockTimeText(1_764_321_156_250n)).toBe("2025-11-28T09:12:36.250Z");
  });
});

describe.each(BACKENDS)("mod-contracts' getState and getDeploy on $name", (backend) => {
  let db: Database;
  let close: () => Promise<void>;
  const reader = new ContractStateReader();
  beforeAll(async () => {
    await backend.start();
    ({ db } = await backend.database(SCHEMA, async () => HEAD));
    close = () => db.close();
    await writeChain(db);
  }, 180_000);
  afterAll(async () => {
    await close?.();
    await reader.close();
    await backend.stop();
  }, 60_000);

  type Routes = ReturnType<typeof routesOf>;
  type AnyRoute = Routes["getState"] | Routes["getDeploy"];
  /** What `route`'s handler gives for `input` read at committed height `at`, finished once that read ended. */
  const given = async (route: AnyRoute, input: Record<string, unknown>, at: bigint) => {
    const returned = await db.read<unknown>((read) =>
      route.handle(route.input.parse(input) as never, {
        read,
        height: at,
        hash: hex(blockHash(at)),
        range: DEFAULT_RANGE_BOUNDS,
        gzip: false,
        queueWrite: () => { throw new Error("the route wrote"); },
      }),
    );
    return outputOf(returned as AfterRead<unknown>);
  };
  /** `route`'s JSON answer to `input` (`getState`'s with `format=json`), as its schema writes it. */
  const ask = async (route: AnyRoute, input: Record<string, unknown>, at = HEAD) => {
    if ("output" in route) return z.encode(route.output, (await given(route, input, at)) as never) as Record<string, unknown>;
    const { json } = (await given(route, { format: "json", ...input }, at)) as JsonAnswer<never>;
    return z.encode(route.json as z.ZodType, json) as Record<string, unknown>;
  };
  const refusalOf = (error: unknown) => {
    expect(error).toBeInstanceOf(RouteError);
    return { kind: (error as RouteError).kind, code: (error as RouteError).code };
  };
  const caught = (asked: Promise<unknown>): Promise<unknown> => asked.then(() => null, (error: unknown) => error);
  /** The refusal of `route` for `input`; `getState`'s in either form, which are one. */
  const refusal = async (route: AnyRoute, input: Record<string, unknown>, at = HEAD) => {
    const refused = refusalOf(await caught(given(route, input, at)));
    if (!("output" in route)) expect(refusalOf(await caught(given(route, { ...input, format: "json" }, at)))).toEqual(refused);
    return refused;
  };

  it("getState without a height reads at the committed height: the block, the state recorded at the last block that touched the contract, the parameters", async () => {
    const source = sourceOf(reader);
    const { getState } = routesOf({ states: source, parametersAt });
    expect(await ask(getState, { address: hex(C1) })).toEqual({
      block: { height: "12", hash: hex(blockHash(12n)), protocolVersion: SPEC_UP },
      state: { height: "11", hash: hex(blockHash(11n)), protocolVersion: SPEC_UP, bytes: "0x6d0b" },
      parameters: "0x6d0c",
    });
    // A read at a lower committed height answers that height's.
    expect(await ask(getState, { address: hex(C1) }, 9n)).toMatchObject({ block: { height: "9" }, state: { height: "8" }, parameters: "0x6d09" });
    expect(source.loads.map((ref) => [ref.height, ref.ledger, hex(ref.key)])).toEqual([
      [11n, "v9", hex(stateKey(C1, 11n))],
      [8n, "v9", hex(stateKey(C1, 8n))],
    ]);
  });

  it("getState at a height gives the state at or below it; state.protocolVersion is the recording block's, block.protocolVersion the asked block's", async () => {
    const { getState } = routesOf({ states: sourceOf(reader), parametersAt });
    // At the deploy's height, the state recorded there.
    expect(await ask(getState, { address: hex(C1), height: "6" })).toEqual({
      block: { height: "6", hash: hex(blockHash(6n)), protocolVersion: SPEC_F },
      state: { height: "6", hash: hex(blockHash(6n)), protocolVersion: SPEC_F, bytes: "0x6d06" },
      parameters: "0x6d06",
    });
    // Recorded at 8, before the runtime upgrade at 10, read at 10.
    expect(await ask(getState, { address: hex(C1), height: 10 })).toMatchObject({
      block: { height: "10", protocolVersion: SPEC_UP },
      state: { height: "8", hash: hex(blockHash(8n)), protocolVersion: SPEC_F },
      parameters: "0x6d0a",
    });
    // Two contracts read at one height name the same block.
    const one = await ask(getState, { address: hex(C1), height: "8" });
    const two = await ask(getState, { address: hex(C3), height: "8" });
    expect(one.block).toEqual(two.block);
    // At F and above, a contract deployed under ledger 8 loads the state the conversion wrote.
    expect(await ask(getState, { address: hex(C2), height: "5" })).toMatchObject({ state: { height: "5", protocolVersion: SPEC_F } });
  });

  it("getState refuses a height above the committed one, a contract no block at or below the height touched, and a ledger 8 state", async () => {
    const source = sourceOf(reader);
    const { getState } = routesOf({ states: source, parametersAt });
    expect(await refusal(getState, { address: hex(C1), height: "13" })).toEqual({ kind: "out-of-range", code: "height-ahead" });
    expect(await refusal(getState, { address: hex(C1), height: "10" }, 9n)).toEqual({ kind: "out-of-range", code: "height-ahead" });
    expect(await refusal(getState, { address: hex(C1), height: "5" })).toEqual({ kind: "not-found", code: "contract-not-found" });
    expect(await refusal(getState, { address: hex(hash(0x77)) })).toEqual({ kind: "not-found", code: "contract-not-found" });
    // C2's last row below F is ledger 8's: refused before any node is read.
    expect(await refusal(getState, { address: hex(C2), height: "4" })).toEqual({ kind: "unimplemented", code: "ledger-8-state" });
    expect(source.loads).toEqual([]);
  });

  it("getState refuses a state over the module's maxStateBytes with its own reader; a node that is not stored is a defect", async () => {
    const small = new ContractStateReader({ maxBytes: 63 });
    try {
      const { getState } = routesOf({ states: statesOf(small, db), parametersAt });
      expect(await refusal(getState, { address: hex(C5), height: "9" })).toEqual({ kind: "resource-exhausted", code: "state-too-large" });
      const missing = await caught(ask(getState, { address: hex(C5), height: "10" }));
      expect(missing).toBeInstanceOf(Error);
      expect(missing).not.toBeInstanceOf(RouteError);
      expect((missing as Error).message).toContain("has a node that is not stored");
    } finally {
      await small.close();
    }
  });

  it("SC-001, FR-014: twenty getState requests that wait for the held thread hold no session, and another route answers", async () => {
    let letGo!: () => void;
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let joining = 0;
    class HeldReader extends ContractStateReader {
      protected override async join(ref: ContractStateRef): Promise<Uint8Array> {
        joining++;
        await held;
        return stateBytes(ref);
      }
    }
    const routes = new ApiRoutes();
    const contracts = routes.open("mod-contracts");
    contracts.registry.binaryRoute(routesOf({ states: statesOf(new HeldReader(), db), parametersAt }).getState);
    const other = routes.open("other");
    other.registry.http("GET", "/other", async (_req, read) => ({ status: 200, body: await read.query("SELECT 1 AS one") }));
    const api = new ModuleApi(routes, { db, timeoutMs: 30_000 });
    const address = hex(C5);
    let answered = 0;
    const requests = Array.from({ length: 20 }, (_, index) =>
      api.answer({ method: "GET", path: "/contracts/state", query: [["address", address], ["height", "9"], ["format", index % 2 === 0 ? "bytes" : "json"]] }).finally(() => answered++),
    );
    const response = await Promise.race([api.answer({ method: "GET", path: "/other" }), new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_000))]);
    expect(response?.status).toBe(200);
    expect(await holdsEverySession(db, backend.singleQueue)).toBe(true);
    // The requests were waiting meanwhile, for one rebuild.
    expect([joining, answered]).toEqual([1, 0]);
    letGo();
    for (const { status, body, headers } of await Promise.all(requests)) {
      const bytes = typeof body === "string" ? JSON.parse(body).state.bytes : hex(body as Uint8Array);
      expect([status, headers["X-Umbra-Height"], bytes]).toEqual([200, "12", "0x6d09"]);
    }
  });

  it("getState refuses a height whose parameters the database does not hold as JSON, and gives its bytes", async () => {
    const { getState } = routesOf({ states: sourceOf(reader), parametersAt: async () => null });
    expect(refusalOf(await caught(ask(getState, { address: hex(C1) })))).toEqual({ kind: "not-found", code: "height-not-stored" });
    expect((await given(getState, { address: hex(C1) }, HEAD)) as BinaryFile).toMatchObject({ contentType: "application/octet-stream", size: 2 });
  });

  describe("getState's bytes, through the module API", () => {
    /** The large stand-in for a state: 20,000 bytes that differ by the height recorded at. */
    const large = (ref: ContractStateRef): Uint8Array => Uint8Array.from({ length: 20_000 }, (_, index) => (index * Number(ref.height)) % 50);
    /** What asks for a state's answer, with the states rebuilt since. */
    const served = () => {
      const rebuilt: bigint[] = [];
      const sent = new SentStates(1_000_000, async (ref) => {
        rebuilt.push(ref.height);
        return large(ref);
      });
      const states: StateSource = { fields, locate: (read, address, height) => reader.locate(read, address, height), bytes: (ref, gzip, signal) => sent.bytes(ref, gzip, signal) };
      const routes = new ApiRoutes();
      routes.open("mod-contracts").registry.binaryRoute(routesOf({ states, parametersAt }).getState);
      const api = new ModuleApi(routes, { db, timeoutMs: 30_000 });
      const get = (query: Record<string, string>, headers: RequestHeaders = {}) => api.answer({ method: "GET", path: "/contracts/state", query: Object.entries(query), headers });
      return { get, rebuilt };
    };
    /** The headers of C1's state at `height`, recorded at `state`. */
    const headersAt = (height: bigint, state: bigint) => ({
      "X-Umbra-Height": "12",
      "X-Umbra-Hash": hex(blockHash(12n)),
      "X-Umbra-Block-Height": String(height),
      "X-Umbra-Block-Hash": hex(blockHash(height)),
      "X-Umbra-Block-Version": String(specAt(height)),
      "X-Umbra-State-Height": String(state),
      "X-Umbra-State-Hash": hex(blockHash(state)),
      "X-Umbra-State-Version": String(specAt(state)),
    });
    const address = hex(C1);

    it("are the JSON's state.bytes, at the committed height and at an old one, with what else the JSON says of the blocks in headers", async () => {
      const { get } = served();
      for (const [query, asked, recorded] of [[{ address }, 12n, 11n], [{ address, height: "10" }, 10n, 8n], [{ address, height: "6", format: "bytes" }, 6n, 6n]] as const) {
        const answer = await get(query);
        expect(answer.status).toBe(200);
        expect(answer.headers).toMatchObject({ "content-type": "application/octet-stream", etag: `"${hex(stateKey(C1, recorded))}"`, vary: "Accept-Encoding", ...headersAt(asked, recorded) });
        const json = await get({ ...query, format: "json" });
        expect(json.headers["content-type"]).toMatch(/^application\/json/);
        const { block, state } = JSON.parse(json.body as string);
        expect(hex(answer.body as Uint8Array)).toBe(state.bytes);
        expect(headersAt(asked, recorded)).toMatchObject({
          "X-Umbra-Block-Height": block.height, "X-Umbra-Block-Hash": block.hash, "X-Umbra-Block-Version": String(block.protocolVersion),
          "X-Umbra-State-Height": state.height, "X-Umbra-State-Hash": state.hash, "X-Umbra-State-Version": String(state.protocolVersion),
        });
      }
    });

    it("are compressed for a client that takes gzip, and a part of them is of the plain ones", async () => {
      const { get, rebuilt } = served();
      const plain = await get({ address });
      const zipped = await get({ address }, { acceptEncoding: "gzip" });
      expect(zipped).toMatchObject({ status: 200, headers: { "content-encoding": "gzip", etag: `"${hex(stateKey(C1, 11n))}-gzip"`, ...headersAt(12n, 11n) } });
      expect((zipped.body as Uint8Array).length).toBeLessThan((plain.body as Uint8Array).length / 2);
      expect(hex(gunzipSync(zipped.body as Uint8Array))).toBe(hex(plain.body as Uint8Array));
      const part = await get({ address }, { acceptEncoding: "gzip", range: "bytes=100-199" });
      expect([part.status, part.headers["content-range"], part.headers.etag]).toEqual([206, "bytes 100-199/20000", plain.headers.etag]);
      expect(hex(part.body as Uint8Array)).toBe(hex((plain.body as Uint8Array).subarray(100, 200)));
      expect(rebuilt).toEqual([11n]);
    });

    it("are not sent again to a client that holds the state, at any height that has it, and no state is rebuilt for it", async () => {
      const { get, rebuilt } = served();
      const etag = `"${hex(stateKey(C1, 8n))}"`;
      for (const height of [8n, 10n]) {
        const answer = await get({ address, height: String(height) }, { ifNoneMatch: etag, acceptEncoding: "gzip" });
        expect(answer).toMatchObject({ status: 304, headers: { etag, ...headersAt(height, 8n) } });
        expect(answer.body).toHaveLength(0);
      }
      expect(rebuilt).toEqual([]);
      expect((await get({ address }, { ifNoneMatch: etag })).status).toBe(200);
    });

    it("are JSON when they are a refusal, the same in either form", async () => {
      const { get } = served();
      for (const [query, status, code] of [
        [{ address, height: "13" }, 400, "height-ahead"],
        [{ address: hex(hash(0x77)) }, 404, "contract-not-found"],
        [{ address: hex(C2), height: "4" }, 501, "ledger-8-state"],
        [{ address: "0x12" }, 400, "invalid-request"],
      ] as const) {
        const answer = await get(query, { acceptEncoding: "gzip", ifNoneMatch: "*" });
        expect([answer.status, JSON.parse(answer.body as string).error.code]).toEqual([status, code]);
        expect(answer.headers["content-type"]).toMatch(/^application\/json/);
        expect(await get({ ...query, format: "json" })).toEqual(answer);
      }
      expect((await get({ address, format: "hex" })).status).toBe(400);
    });
  });

  it("getDeploy gives the deploy's block, time, transaction, outcome and segment", async () => {
    const { getDeploy } = routesOf({ states: sourceOf(reader), parametersAt });
    expect(await ask(getDeploy, { address: hex(C1) })).toEqual({
      deploy: { height: "6", blockHash: hex(blockHash(6n)), blockTime: blockTimeText(timeMs(6n)), txIndex: 1, txHash: hex(txHash(6n, 1)), outcome: "success", segment: 0 },
    });
    // A deploy in a transaction whose other segment failed.
    expect(await ask(getDeploy, { address: hex(C3) })).toMatchObject({
      deploy: { height: "7", blockTime: "2025-11-28T09:13:18.250Z", txIndex: 0, txHash: hex(txHash(7n, 0)), outcome: "partial", segment: 1 },
    });
    expect(await ask(getDeploy, { address: hex(C4) })).toMatchObject({ deploy: { height: "12" } });
  });

  it("getDeploy refuses an address no applied deploy at or below the committed height created", async () => {
    const { getDeploy } = routesOf({ states: sourceOf(reader), parametersAt });
    expect(await refusal(getDeploy, { address: hex(hash(0x77)) })).toEqual({ kind: "not-found", code: "contract-not-found" });
    // C5 has states but no deploy row; C4 was deployed above 11.
    expect(await refusal(getDeploy, { address: hex(C5) })).toEqual({ kind: "not-found", code: "contract-not-found" });
    expect(await refusal(getDeploy, { address: hex(C4) }, 11n)).toEqual({ kind: "not-found", code: "contract-not-found" });
  });
});

describe("mod-contracts' input schemas for getState and getDeploy", () => {
  const { getState, getDeploy } = routesOf({ states: {} as StateSource, parametersAt });
  const address = `0x${"5c".repeat(32)}`;

  it("take a 32-byte address as 0x and lowercase hex, and a height as digits", () => {
    expect(getState.input.parse({ address })).toEqual({ address });
    expect(getState.input.parse({ address, height: "3650112" })).toEqual({ address, height: 3_650_112n });
    expect(getDeploy.input.parse({ address })).toEqual({ address });
  });

  it("refuse an address in uppercase, without 0x, or of 31 bytes, a malformed height, and a parameter they do not declare", () => {
    for (const bad of [`0x${"5C".repeat(32)}`, "5c".repeat(32), `0x${"5c".repeat(31)}`, `0x${"5c".repeat(33)}`, "mn_addr1q"]) {
      expect(getState.input.safeParse({ address: bad }).success, bad).toBe(false);
      expect(getDeploy.input.safeParse({ address: bad }).success, bad).toBe(false);
    }
    for (const height of ["-1", "1.5", "01", "x", "9223372036854775808"]) expect(getState.input.safeParse({ address, height }).success, height).toBe(false);
    expect(getState.input.safeParse({}).success).toBe(false);
    expect(getDeploy.input.safeParse({ address, height: "1" }).success).toBe(false);
  });
});
