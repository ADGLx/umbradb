import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { CORE_UNSHIELDED_ID, type UnshieldedBlockChange } from "../../../src/backbone/core-unshielded/index.js";
import { UMBRADB_VERSION } from "../../../src/config/build.js";
import { dustInitialNonce } from "../../../src/features/mod-unshielded/dust.js";
import { addressPrefix, addressPrefixOf, changeMessages, MOD_UNSHIELDED, MOD_UNSHIELDED_CHANGES } from "../../../src/features/mod-unshielded/mod-unshielded.js";
import { ChangesMessage, MAX_MESSAGE_CHANGES } from "../../../src/features/mod-unshielded/schemas.js";
import { encodeUnshieldedAddress } from "../../../src/helpers/bech32m.js";
import { startUmbraDB } from "../../../src/library/start-umbradb.js";
import { defineModule, type ModuleDeclaration, type ProcessContext } from "../../../src/modules/declaration.js";
import { planTopicFilter } from "../../../src/modules/topic-filter.js";
import { InMemoryBlockSource } from "../../../src/runner/in-memory-source.js";
import { resolveDeclarations } from "../../../src/runner/resolve.js";
import { dustBlock } from "../../backbone/dust-modules.js";
import { NIGHT_HEX, OTHER_TOKEN_HEX, type RecordedBlock, recordedChain } from "../../ledger/unshielded-fixtures.js";
import { cursorReaches, libraryData } from "../../library/library-fixtures.js";
import { Client } from "../../library/mounted-fixtures.js";
import { PROCESS_BACKENDS } from "../../runner/process-backends.js";

/**
 * `mod-unshielded` as a module: its declaration, the messages of its topic, and a run through the real process.
 * - the declaration: what it requires, its routes and its topic with the filter on `address`;
 * - the prefix of its addresses: the core's network, or its own `networkId` on a custom network;
 * - {@link changeMessages}: one message per address a block touched, the limit of 256 changes;
 * - the process (`startUmbraDB`, PostgreSQL and PGlite) with `core-unshielded` and `mod-unshielded` on a chain built
 *   with the v9 package (`recordedChain`): the routes over HTTP give each wallet's outputs, whose unspent ones are the
 *   ledger's own set for the address, and a subscription filtered by an address gets that address's changes of each
 *   block and no other's.
 */

const hash = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;
const K = hash(0x1f);
const M = hash(0x2e);
const PREFIX = "mn_addr_preprod";
const addr = (owner: Uint8Array, prefix = PREFIX): string => encodeUnshieldedAddress(prefix, owner);
/** A process context of the module on `network`, with its own `settings`. */
const context = (network: string, settings: Record<string, unknown> = {}): ProcessContext => ({
  items: new Map<string, unknown>([["config", { entries: [{ id: "core", buildVersion: true, settings: { network } }] }]]),
  revisions: [{ start: 0n, stop: null, version: UMBRADB_VERSION, settings }],
  publish: () => undefined,
  provided: () => false,
});
const change = (kind: "created" | "spent", owner: Uint8Array, id: number, txIndex: number, value = 5n): UnshieldedBlockChange => ({
  kind, intentHash: hash(id), outputNo: 0, owner, tokenType: new Uint8Array(32), value, txIndex, seq: kind === "created" ? 0 : null,
});

describe("mod-unshielded's declaration", () => {
  it("is a feature module without state that requires core-unshielded's two items and the blocks, and may start at any height", () => {
    expect(MOD_UNSHIELDED).toMatchObject({
      id: "mod-unshielded",
      requires: ["unshielded-outputs", "unshielded-changes", "blocks", "config"],
      mayUse: ["dust-generations", "ledger-version"],
      provides: [],
      migrations: [],
      startsMidChain: true,
    });
    expect(Object.keys(MOD_UNSHIELDED.points).sort()).toEqual(["on-db-write", "on-start-api"]);
    expect(MOD_UNSHIELDED.entry({ start: 0, config: {} }).id).toBe("mod-unshielded");
    // Its one setting: the network identifier of a custom network.
    expect(MOD_UNSHIELDED.configSchema.parse({})).toEqual({});
    expect(MOD_UNSHIELDED.configSchema.parse({ networkId: "testing-env" })).toEqual({ networkId: "testing-env" });
    for (const networkId of ["", "Preprod", "a_b", "a b"]) expect(MOD_UNSHIELDED.configSchema.safeParse({ networkId }).success, networkId).toBe(false);
    // The command's build takes it as a user module, beside the core modules.
    const build = resolveDeclarations({ userModules: [MOD_UNSHIELDED] });
    expect(build.user.map((module) => module.id)).toEqual(["mod-unshielded"]);
    expect(build.core.map((module) => module.id)).toContain("core-unshielded");
  });

  it("registers its two routes and declares one topic, filtered and indexed by the message's address", async () => {
    const routes: { name: string; http?: unknown }[] = [];
    await MOD_UNSHIELDED.points["on-start-api"]?.(context("preprod"), { route: (route: { name: string; http?: unknown }) => routes.push(route) } as never);
    expect(routes.map((route) => [route.name, route.http])).toEqual([
      ["getOutputs", { method: "GET", path: "/v1/outputs" }],
      ["getChanges", { method: "GET", path: "/v1/changes" }],
    ]);
    expect(MOD_UNSHIELDED.topics).toEqual([MOD_UNSHIELDED_CHANGES]);
    expect(MOD_UNSHIELDED_CHANGES).toMatchObject({ name: "changes", filter: { address: { max: 256 } }, indexBy: "address" });
    const plan = planTopicFilter(MOD_UNSHIELDED_CHANGES);
    expect(plan?.fields.map((field) => [field.name, field.optional, field.max])).toEqual([["address", false, 256]]);
    expect(plan?.index).toBe(0);
  });
});

describe("mod-unshielded's address prefix", () => {
  it("is the core's network: mn_addr on mainnet, mn_addr_<network> on the other known networks", () => {
    expect(["mainnet", "preprod", "preview", "stagenet", "undeployed"].map((network) => addressPrefix(network, undefined))).toEqual([
      "mn_addr", "mn_addr_preprod", "mn_addr_preview", "mn_addr_stagenet", "mn_addr_undeployed",
    ]);
    expect(addressPrefixOf(context("preview"))).toBe("mn_addr_preview");
  });

  it("on a custom network is the module's networkId, which is required there and refused on a known network", () => {
    expect(addressPrefix("custom", "testing-env")).toBe("mn_addr_testing-env");
    expect(addressPrefixOf(context("custom", { networkId: "dev" }))).toBe("mn_addr_dev");
    expect(() => addressPrefix("custom", undefined)).toThrow("mod-unshielded: on a custom network its setting networkId is required");
    expect(() => addressPrefix("preprod", "preprod")).toThrow("mod-unshielded: its setting networkId is given only with the network custom");
    expect(() => addressPrefixOf({ ...context("preprod"), items: new Map() })).toThrow("mod-unshielded ran without the core's network setting");
  });

  it("stops the start on a custom network without networkId, registering no route", async () => {
    const routes: unknown[] = [];
    const start = MOD_UNSHIELDED.points["on-start-api"]?.(context("custom"), { route: (route: unknown) => routes.push(route) } as never);
    await expect(start).rejects.toThrow("networkId is required");
    expect(routes).toEqual([]);
  });
});

describe("mod-unshielded's messages of a block", () => {
  it("one message per address the block touched, in the order it first touched them, each with its spent and created outputs in the block's order", () => {
    const changes = [change("spent", K, 1, 0, 9n), change("created", M, 2, 0), change("created", K, 3, 0, 4n), change("spent", M, 4, 2), change("created", K, 5, 3)];
    const messages = changeMessages(PREFIX, changes);
    const row = (id: number, txIndex: number, value = 5n) => ({ intentHash: hex(hash(id)), outputNo: 0, tokenType: hex(new Uint8Array(32)), value, txIndex, registeredForDustGeneration: null });
    expect(messages).toEqual([
      { address: addr(K), spent: [row(1, 0, 9n)], created: [row(3, 0, 4n), row(5, 3)] },
      { address: addr(M), spent: [row(4, 2)], created: [row(2, 0)] },
    ]);
    // On the wire a value is digits in a string.
    expect(z.encode(ChangesMessage, messages[0] as ChangesMessage)).toMatchObject({ spent: [{ value: "9", txIndex: 0 }] });
    expect(changeMessages(PREFIX, [])).toEqual([]);
    // The same owner on Mainnet is another text, of the prefix mn_addr.
    expect(changeMessages("mn_addr", changes).map((message) => message.address)).toEqual([addr(K, "mn_addr"), addr(M, "mn_addr")]);
    expect(addr(K)).toMatch(/^mn_addr_preprod1/);
    // With each change's Dust registration, each row carries its own.
    const flagged = changeMessages(PREFIX, changes, [true, false, false, true, true]);
    expect(flagged.map((message) => [...message.spent, ...message.created].map((r) => [r.intentHash, r.registeredForDustGeneration]))).toEqual([
      [[hex(hash(1)), true], [hex(hash(3)), false], [hex(hash(5)), true]],
      [[hex(hash(4)), true], [hex(hash(2)), false]],
    ]);
  });

  it("an address with more than 256 changes in a block gets a message that says so and carries no row; 256 are carried", () => {
    const many = (count: number, owner: Uint8Array) => Array.from({ length: count }, (_, i) => change(i % 2 === 0 ? "created" : "spent", owner, i % 256, i));
    const [full, other] = changeMessages(PREFIX, [...many(MAX_MESSAGE_CHANGES, K), ...many(MAX_MESSAGE_CHANGES + 1, M)]) as [ChangesMessage, ChangesMessage];
    // A whole message has no incompleteResponse field at all; the field is never false.
    expect([full.address, "incompleteResponse" in full, full.spent.length + full.created.length]).toEqual([addr(K), false, 256]);
    expect(other).toEqual({ address: addr(M), incompleteResponse: true, spent: [], created: [] });
    expect(z.encode(ChangesMessage, other)).toEqual({ address: addr(M), incompleteResponse: true, spent: [], created: [] });
    // A message's address is never hex.
    expect(ChangesMessage.safeParse({ ...other, address: hex(M) }).success).toBe(false);
    expect(ChangesMessage.safeParse({ ...full, incompleteResponse: false }).success).toBe(false);
  });

  it("emits each message at on-db-write, and nothing for a block without a change", async () => {
    const emitted: [unknown, unknown][] = [];
    const topics = { emit: (topic: unknown, value: unknown) => emitted.push([topic, value]) };
    const changes = [change("created", K, 1, 0), change("created", M, 2, 1)];
    const p = context("preprod");
    await MOD_UNSHIELDED.points["on-db-write"]?.(p, dustBlock(5, undefined, "v9", { "unshielded-changes": changes }), {} as never, topics as never);
    expect(emitted.map(([topic, value]) => [topic === MOD_UNSHIELDED_CHANGES, (value as ChangesMessage).address])).toEqual([[true, addr(K)], [true, addr(M)]]);
    emitted.length = 0;
    await MOD_UNSHIELDED.points["on-db-write"]?.(p, dustBlock(6, undefined, "v9", { "unshielded-changes": [] }), {} as never, topics as never);
    expect(emitted).toEqual([]);
  });

  it("with dust-generations provided, flags a change registered by the block's own first coins or by a stored one of its era", async () => {
    const emitted: ChangesMessage[] = [];
    const topics = { emit: (_topic: unknown, value: unknown) => emitted.push(value as ChangesMessage) };
    const stored = change("spent", K, 1, 0);
    const own = change("created", K, 2, 0);
    const other = change("created", K, 3, 1);
    const nonce = (c: UnshieldedBlockChange) => dustInitialNonce(c.intentHash, c.outputNo);
    // Blocks 1 to 9 stored, of ledger 8; block 10 is the first of ledger 9, which wipes the Dust state.
    const eraStarts: unknown[] = [];
    const w = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("first_coins")) {
          eraStarts.push(params[1]);
          return [{ initial_nonce: nonce(stored) }];
        }
        if (sql.includes("min(height)")) return [{ low: "1", high: "9" }];
        return [{ height: "1", ledger_version: "v8" }];
      },
    };
    const block = (height: number, ledger: string) =>
      dustBlock(height, undefined, ledger, {
        "unshielded-changes": [stored, own, other],
        "dust-generations": { firstCoins: [{ initialNonce: nonce(own) }], updates: [] },
      });
    const p = { ...context("preprod"), provided: () => true };
    await MOD_UNSHIELDED.points["on-db-write"]?.(p, block(10, "v9"), w as never, topics as never);
    expect(emitted.flatMap((message) => [...message.spent, ...message.created].map((r) => r.registeredForDustGeneration))).toEqual([true, true, false]);
    // The stored first coins are read from the block's own era, which starts at the block.
    expect(eraStarts).toEqual([10n]);
    // A block without changes is still observed, so the next block continues the held eras without a gap.
    const next = (height: number, changes: UnshieldedBlockChange[]) => ({ ...block(height, "v9"), items: new Map([...block(height, "v9").items, ["unshielded-changes", changes]]), continues: true });
    await MOD_UNSHIELDED.points["on-db-write"]?.(p, next(11, []), w as never, topics as never);
    await MOD_UNSHIELDED.points["on-db-write"]?.(p, next(12, [stored]), w as never, topics as never);
    expect(eraStarts).toEqual([10n, 10n]);
    eraStarts.length = 0;
    // Without the provider nothing is read and every flag is null.
    emitted.length = 0;
    await MOD_UNSHIELDED.points["on-db-write"]?.(context("preprod"), block(10, "v9"), w as never, topics as never);
    expect(emitted.flatMap((message) => [...message.spent, ...message.created].map((r) => r.registeredForDustGeneration))).toEqual([null, null, null]);
    expect(eraStarts).toEqual([]);
  });
});

/**
 * A module that gives `core-unshielded` what `core-block-parsed`, `core-tx-results` and `core-ledger-state` give it,
 * from the recorded chain: block h is the chain's block h, and block 0 has no transaction.
 */
function recordedProvider(blocks: readonly RecordedBlock[]): ModuleDeclaration {
  const at = (height: bigint): RecordedBlock | undefined => blocks[Number(height) - 1];
  return defineModule({
    id: "test-ledger",
    version: "1.0.0",
    requires: ["block-header"],
    provides: ["block-parsed", "tx-results", "segment-results"].map((name) => ({ name, lifetimes: ["block" as const] })),
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-parse"(_p, b, out) {
        const recorded = at(b.height);
        out.put("block-parsed", { ledger: "v9", transactions: recorded?.transactions ?? [] });
        out.put("tx-results", recorded?.outcomes ?? []);
        out.put("segment-results", recorded?.results ?? []);
      },
    },
  }) as ModuleDeclaration;
}

describe.each(PROCESS_BACKENDS)("core-unshielded and mod-unshielded in the process on $name", (backend) => {
  let chain: Awaited<ReturnType<typeof recordedChain>>;
  beforeAll(async () => {
    chain = await recordedChain("v9");
    await backend.start();
  }, 240_000);
  afterAll(() => backend.stop(), 60_000);

  it("serves each wallet's outputs over HTTP and sends a filtered subscriber its address's changes of each block, no other's", async () => {
    const { a, b, blocks } = chain;
    // The tests' network is a custom one, so the module's entry names it: the addresses are mn_addr_test1….
    const bytesOf = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
    const addressA = addr(bytesOf(a.address), "mn_addr_test");
    const addressB = addr(bytesOf(b.address), "mn_addr_test");
    expect(addressA).toMatch(/^mn_addr_test1/);
    const db = await backend.database();
    const provider = recordedProvider(blocks);
    const modules = [provider, MOD_UNSHIELDED as ModuleDeclaration];
    const data = libraryData(db.setting, modules, {}, 0);
    const source = new InMemoryBlockSource({ head: 2n });
    const handle = startUmbraDB({
      config: {
        data: {
          entries: [
            ...(data.entries as { id: string }[]).map((entry) => (entry.id === MOD_UNSHIELDED.id ? { ...entry, config: { networkId: "test" } } : entry)),
            { id: CORE_UNSHIELDED_ID, start: 0, version: UMBRADB_VERSION, config: {} },
          ],
        },
      },
      modules,
      source,
      network: { api: { port: 0 } },
    });
    try {
      await handle.started;
      await cursorReaches(handle, 2n);
      const api = handle.status().listening.api;
      if (api === null) throw new Error("the module API does not listen");
      const origin = `http://${api.host.includes(":") ? `[${api.host}]` : api.host}:${api.port}`;
      const get = async (path: string): Promise<{ status: number; json: Record<string, unknown> }> => {
        const answer = await fetch(`${origin}${path}`);
        return { status: answer.status, json: (await answer.json()) as Record<string, unknown> };
      };

      // At height 2: A's two claims (the first spent by block 2) and its change of block 2.
      const early = await get(`/mod-unshielded/v1/outputs?address=${addressA}`);
      expect(early.status).toBe(200);
      expect(early.json).toMatchObject({ height: "2", nextCursor: null });
      expect((early.json.outputs as Record<string, unknown>[]).map((output) => [output.value, output.height, output.spentHeight])).toEqual([
        ["5000000", "1", "2"],
        ["4000000", "1", null],
        ["3000000", "2", null],
      ]);

      // A subscribes with its address, B's client with B's; a third names an address the chain never touches.
      const subscribe = async (address: string): Promise<Client> => {
        const client = await Client.connect(origin.replace("http", "ws"));
        client.send({ type: "subscribe", topics: { "mod-unshielded.changes": { address: [address] } } });
        expect(await client.until(1)).toMatchObject([{ type: "subscribed", height: "2" }]);
        return client;
      };
      const [clientA, clientB, clientNone] = [await subscribe(addressA), await subscribe(addressB), await subscribe(addr(hash(0x77), "mn_addr_test"))];
      source.finalize(7n);
      await cursorReaches(handle, 7n);
      const framesOf = async (client: Client) =>
        ((await client.until(6)).slice(1) as { type: string; height: string; messages: { topic: string; value: ChangesMessageWire }[] }[]).map((frame) => [
          frame.type,
          frame.height,
          frame.messages.map((message) => [message.topic, message.value.address, "incompleteResponse" in message.value, shown(message.value.spent), shown(message.value.created)]),
        ]);
      type ChangesMessageWire = { address: string; incompleteResponse?: true; spent: WireRow[]; created: WireRow[] };
      type WireRow = { tokenType: string; value: string; txIndex: number; outputNo: number };
      const shown = (rows: WireRow[]) => rows.map((row) => [row.tokenType === `0x${NIGHT_HEX}` ? "NIGHT" : row.tokenType === `0x${OTHER_TOKEN_HEX}` ? "OTHER" : row.tokenType, row.value, row.txIndex, row.outputNo]);
      const TOPIC = "mod-unshielded.changes";
      // Blocks 3 to 7: partial, a failure by the ledger, a failure on chain, created and spent in one block, empty.
      expect(await framesOf(clientA)).toEqual([
        ["height", "3", [[TOPIC, addressA, false, [["NIGHT", "4000000", 0, 0], ["NIGHT", "3000000", 0, 1]], [["OTHER", "5", 0, 0]]]]],
        ["height", "4", []],
        ["height", "5", []],
        ["height", "6", [[TOPIC, addressA, false, [["OTHER", "11", 1, 0]], [["OTHER", "11", 0, 0]]]]],
        ["height", "7", []],
      ]);
      expect(await framesOf(clientB)).toEqual([
        ["height", "3", [[TOPIC, addressB, false, [], [["NIGHT", "4000000", 0, 0], ["NIGHT", "3000000", 0, 0]]]]],
        ["height", "4", []],
        ["height", "5", []],
        ["height", "6", [[TOPIC, addressB, false, [], [["OTHER", "11", 1, 0]]]]],
        ["height", "7", []],
      ]);
      expect((await framesOf(clientNone)).map(([, , messages]) => messages)).toEqual([[], [], [], [], []]);

      // The same changes from getChanges since the height the subscription was acknowledged at.
      const changes = await get(`/mod-unshielded/v1/changes?address=${addressA}&since=2`);
      expect(changes.json).toMatchObject({ height: "7", nextCursor: null });
      expect((changes.json.outputs as Record<string, unknown>[]).map((output) => [output.value, output.height, output.spentHeight, output.spentTxIndex])).toEqual([
        ["5", "3", null, null],
        ["11", "6", "6", 1],
        ["4000000", "1", "3", 0],
        ["3000000", "2", "3", 0],
        // Created and spent above height 2: given in both parts, the same row.
        ["11", "6", "6", 1],
      ]);

      // Each wallet's unspent rows are the ledger's own set for its address after block 7.
      const last = blocks[6] as RecordedBlock;
      for (const [address, raw] of [[addressA, a.address], [addressB, b.address]] as const) {
        const all = await get(`/mod-unshielded/v1/outputs?address=${address}&limit=1000`);
        expect(all.json).toMatchObject({ height: "7", nextCursor: null });
        const unspent = (all.json.outputs as Record<string, string | number | null>[])
          .filter((output) => output.spentHeight === null)
          .map((output) => `${String(output.intentHash).slice(2)}:${output.outputNo}:${raw}:${String(output.tokenType).slice(2)}:${output.value}`)
          .sort();
        expect(unspent, address).toEqual(last.set.filter((text) => text.split(":")[2] === raw));
        expect(unspent.length).toBeGreaterThan(0);
      }

      // What the HTTP adapter refuses and how it writes a route's refusal.
      expect((await get("/mod-unshielded/v1/outputs?address=0x12")).status).toBe(400);
      // The same owner as hex, and as an address of another network: refused, with the module API's code.
      for (const other of [`0x${a.address}`, addr(bytesOf(a.address), "mn_addr_preprod"), addr(bytesOf(a.address), "mn_addr")]) {
        const refused = await get(`/mod-unshielded/v1/outputs?address=${other}`);
        expect([refused.status, (refused.json.error as { code: string }).code], other).toEqual([400, "invalid-request"]);
      }
      const above = await get(`/mod-unshielded/v1/changes?address=${addressA}&since=8`);
      expect(above.json).toMatchObject({ error: { code: "since-above-height" } });
      expect(above.status).toBeGreaterThanOrEqual(400);
      for (const client of [clientA, clientB, clientNone]) await client.close();
    } finally {
      await handle.stop();
    }
  }, 240_000);
});
