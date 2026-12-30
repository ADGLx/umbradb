import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM } from "../../../src/backbone/core-ledger-state/core-ledger-state.js";
import { CommitmentsBuilder } from "../../../src/features/mod-shielded-commitments/builder.js";
import { MOD_SHIELDED_REGISTRY_ITEM } from "../../../src/features/mod-shielded/mod-shielded.js";
import { OutputsBuilder } from "../../../src/features/mod-shielded-outputs/builder.js";
import { MOD_SHIELDED_OUTPUTS, MOD_SHIELDED_OUTPUTS_ID, modShieldedOutputs } from "../../../src/features/mod-shielded-outputs/mod-shielded-outputs.js";
import type { TestChain } from "../../private-sync/tables/follow/chain.js";
import { SMALL } from "../../private-sync/tables/follow/chain.js";
import { expectFollowedEqualsWhole, requestsFor } from "../../private-sync/tables/follow/harness.js";
import type { StandInEngine, StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { placeRecord, recordOfRow } from "../../../src/private-sync/tables/index.js";
import { type ReadSource, SubmoduleRegistry, type SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import { BACKENDS, type TestDatabase } from "../../db/backends.js";
import { follow, makeCore, tempFolder } from "../../private-sync/tables/module/harness.js";
import { ChainModel, ModelSubmodule } from "../../private-sync/tables/module/model.js";
import { LEDGER_TABLES_SQL, readsOf, StoredChain } from "../mod-shielded-commitments/stored-rows.js";
import { StoredOutputs } from "./stored-outputs.js";
import { STORED_HEIGHT } from "../../backbone/ledger-state-rows.js";

/**
 * The module `mod-shielded-outputs`: its declaration and registration, and its builder in `mod-shielded`'s core over
 * stored rows on both backends, with `mod-shielded-commitments`' builder for the file part, on the stand-in engine at the
 * table layer's small test profile (named as such: it answers no real request, and the records are read from its
 * cells): the table followed block by block equal to one built whole at every height, a block without outputs doing no
 * work, a block crossing into the next column block, a capacity step and a split beside the chain, an empty chain, and
 * the names that leave the manifest when this submodule fails or is absent.
 */

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const folders: { done(): void }[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) f.done();
});
const folder = (): string => {
  const f = tempFolder();
  folders.push(f);
  return f.path;
};

describe("mod-shielded-outputs: the declaration", () => {
  it("is a module of no table, route or setting, requiring mod-shielded's registry and the ledger's events and states", () => {
    expect(MOD_SHIELDED_OUTPUTS.id).toBe(MOD_SHIELDED_OUTPUTS_ID);
    expect(MOD_SHIELDED_OUTPUTS_ID).toBe("mod-shielded-outputs");
    expect(MOD_SHIELDED_OUTPUTS).toMatchObject({ provides: [], migrations: [], startsMidChain: true });
    expect(MOD_SHIELDED_OUTPUTS.requires).toEqual([MOD_SHIELDED_REGISTRY_ITEM, LEDGER_EVENTS_ITEM, LEDGER_STATE_ITEM]);
    expect(Object.keys(MOD_SHIELDED_OUTPUTS.points)).toEqual(["on-start-api"]);
    expect(MOD_SHIELDED_OUTPUTS.configSchema.parse({})).toEqual({});
  });

  it("registers the table part of commitments with mod-shielded's registry from on-start-api, one builder a process", async () => {
    const module = modShieldedOutputs();
    const registries = [new SubmoduleRegistry("mod-shielded"), new SubmoduleRegistry("mod-shielded")];
    for (const registry of registries) {
      const p = { items: new Map([[MOD_SHIELDED_REGISTRY_ITEM, registry]]) };
      await module.points["on-start-api"]!(p as never, undefined as never);
    }
    const [a, b] = registries.map((r) => r.registrations[0]!);
    expect(a).toMatchObject({ id: "mod-shielded-outputs", names: { commitments: ["table"] } });
    expect(a!.builder).toBeInstanceOf(OutputsBuilder);
    expect(b!.builder).not.toBe(a!.builder);
    expect(registries[0]!.holder("commitments", "table")).toBe("mod-shielded-outputs");
    expect(registries[0]!.holder("commitments", "file")).toBeUndefined();
  });
});

/** The chain as the table layer's whole-table check reads it: the records of `commitments` at a height. */
function testChain(outputs: StoredOutputs): TestChain {
  const specs = new Map([["commitments", { name: "commitments", layout: "records", recordBytes: 98 }]]);
  return { specs, items: (_name: string, height: number) => outputs.records(height) } as unknown as TestChain;
}

/** The record of `key` read from the cells of the stand-in table the core's follower serves now. */
function servedRecord(core: SyncModuleCore, key: number): Uint8Array {
  const view = core.follower!.view("commitments");
  const layout = { rows: view.rows, tables: view.tables };
  const place = placeRecord(SMALL, 98, layout, key);
  const table = core.follower!.name("commitments").table(place.table)!.table as StandInTable;
  const cells = new Uint16Array(table.served * SMALL.ring);
  for (let b = 0; b < table.served; b++) {
    const block = table.cellsOf(b);
    for (let c = 0; c < SMALL.ring; c++) cells[b * SMALL.ring + c] = block[c * table.rows + place.row]!;
  }
  return recordOfRow(SMALL, 98, layout, key, cells);
}

describe.each(BACKENDS)("mod-shielded-outputs in mod-shielded's core over stored rows on $name", (backend) => {
  beforeAll(() => backend.start(), 180_000);
  afterAll(() => backend.stop(), 60_000);

  const model = new ChainModel("outputs in the core");

  /** A core over `reads` with the file's builder and this one (unless `without`), and `rest` for the other names. */
  function core(reads: ReadSource, setup: { readonly chunks?: Record<string, number>; readonly rest?: ModelSubmodule[]; readonly without?: boolean; readonly windowHeights?: number } = {}) {
    const made = makeCore({ model, submodules: setup.rest ?? [], folder: folder(), reads, ...(setup.chunks === undefined ? {} : { chunks: setup.chunks }) });
    made.registry.register({ id: "mod-shielded-commitments", names: { commitments: ["file"] }, builder: new CommitmentsBuilder({ pieceBytes: 4096, rangeHeights: 5 }) });
    if (setup.without !== true) made.registry.register({ id: "mod-shielded-outputs", names: { commitments: ["table"] }, builder: new OutputsBuilder({ piecePositions: 300 }) });
    return made;
  }

  async function stored(outputs: StoredOutputs, damage?: { skip?: number }): Promise<TestDatabase> {
    const database = await backend.database(LEDGER_TABLES_SQL, STORED_HEIGHT);
    await outputs.write(database.db, 0, outputs.head, damage);
    return database;
  }

  it("follows its table block by block equal to one built whole at every height; a block without outputs does no work, one crossing a column block serves one more", async () => {
    // Up to the start: 3 blocks, 600 records. Then blocks without outputs, of one, crossing into block 1 (1,280 records a
    // block of 256 rows on the small profile) and later into block 2. All within one step of 4,000 records, further from
    // its end than the margin, so no next layout is built beside the blocks and every compile is a chain block's own.
    const outputs = new StoredOutputs("outputs followed", [200, 0, 400, 0, 1, 0, 700, 3, 0, 0, 90, 1200, 1, 0, 5]);
    const database = await stored(outputs);
    try {
      const { core: c, logs, engine } = core(readsOf(database.db), { chunks: { commitments: 4000 } });
      c.head(outputs.head, 2);
      await c.idle();
      const chain = testChain(outputs);
      expect(c.published().latest!.manifest.names.commitments).toMatchObject({ entries: outputs.sizes[2], tableBytes: 98, tables: 1, rows: 256, cols: 256 });
      await expectFollowedEqualsWhole(c.follower!, chain, SMALL);
      let compiles = (engine as StandInEngine).compiles.length;
      let view = c.follower!.view("commitments");
      await follow(c, 3, outputs.head, async (h) => {
        const entry = c.published().latest!.manifest.names.commitments!;
        expect([entry.entries, entry.tableBytes], `height ${h}`).toEqual([outputs.sizes[h], 98]);
        await expectFollowedEqualsWhole(c.follower!, chain, SMALL);
        const now = c.follower!.view("commitments");
        const made = (engine as StandInEngine).compiles.length - compiles;
        if (outputs.counts[h] === 0) {
          // No change: no block compiled, and every block keeps the height it last changed.
          expect(made, `compiles at ${h}`).toBe(0);
          expect(now.changed, `changed at ${h}`).toEqual(view.changed);
        } else {
          expect(made, `compiles at ${h}`).toBeGreaterThan(0);
        }
        // Served blocks: the blocks holding records, ⌈records / 1,280⌉.
        expect(now.cols / SMALL.ring, `blocks served at ${h}`).toBe(Math.max(1, Math.ceil(outputs.sizes[h]! / 1280)));
        compiles = (engine as StandInEngine).compiles.length;
        view = now;
      });
      expect(view.cols / SMALL.ring).toBe(3);
      for (const key of [0, 1279, 1280, outputs.sizes[outputs.head]! - 1]) expect(hex(servedRecord(c, key)), `record ${key}`).toBe(hex(outputs.record(key)));
      expect(logs.filter((line) => /dropped|absent: its start/.test(line))).toEqual([]);
      await c.close();
    } finally {
      await database.db.close();
    }
  }, 120_000);

  it("passes a capacity step and a split beside the chain, reading its source at the height each build started at", async () => {
    // A chunk of 300 records: capacity steps; then past the small profile's 20,480 records a table, a split into two.
    const outputs = new StoredOutputs("outputs split", [19_000]);
    outputs.add(...Array.from({ length: 16 }, (_, i) => 150 + ((i * 53) % 120)));
    const database = await stored(outputs);
    try {
      const { core: c, logs } = core(readsOf(database.db), { chunks: { commitments: 300 } });
      c.head(outputs.head, 0);
      await c.idle();
      expect(c.follower!.view("commitments").tables).toBe(1);
      const chain = testChain(outputs);
      const capacities = new Set<number>();
      await follow(c, 1, outputs.head, async () => {
        await c.follower!.settled();
        capacities.add(c.follower!.view("commitments").capacity);
      });
      expect(capacities.size).toBeGreaterThan(1);
      const view = c.follower!.view("commitments");
      expect(view.tables).toBe(2);
      await expectFollowedEqualsWhole(c.follower!, chain, SMALL);
      const entry = c.published().latest!.manifest.names.commitments!;
      expect([entry.tables, entry.entries]).toEqual([2, outputs.sizes[outputs.head]]);
      // A record's table is its position mod 2.
      const size = outputs.sizes[outputs.head]!;
      for (const key of [0, 1, 2, 19_001, size - 2, size - 1]) {
        expect(placeRecord(SMALL, 98, { rows: view.rows, tables: 2 }, key).table).toBe(key % 2);
        expect(hex(servedRecord(c, key)), `record ${key}`).toBe(hex(outputs.record(key)));
      }
      expect(logs.filter((line) => /dropped|stopped/.test(line))).toEqual([]);
      await c.close();
    } finally {
      await database.db.close();
    }
  }, 180_000);

  it("publishes commitments of 0 entries at its smallest shape for a chain with no shielded output", async () => {
    const outputs = new StoredOutputs("no outputs", [0, 0, 0, 0]);
    const database = await stored(outputs);
    try {
      const { core: c } = core(readsOf(database.db));
      c.head(outputs.head, 1);
      await c.idle();
      await follow(c, 2, outputs.head);
      expect(c.published().latest!.manifest.names.commitments).toMatchObject({ entries: 0, tableBytes: 98, tables: 1, rows: 256, cols: 256 });
      const call = requestsFor(SMALL, 256);
      const answer = await c.follower!.answer({ name: "commitments", table: 0, height: outputs.head }, call);
      expect(answer.length).toBeGreaterThan(0);
      await c.close();
    } finally {
      await database.db.close();
    }
  });

  it("is dropped at a block with a gap in its positions: commitments and paths leave the manifest, nullifiers stay", async () => {
    const chain = new StoredChain(model);
    const head = 40;
    const position = model.outputsBefore(25);
    const gapHeight = Array.from({ length: head }, (_, h) => h).find((h) => model.outputs(h)[0] <= position && position < model.outputs(h)[1])!;
    const database = await backend.database(LEDGER_TABLES_SQL, STORED_HEIGHT);
    try {
      await chain.write(database.db, 0, head, { skip: position });
      const rest = new ModelSubmodule(model, { id: "test-rest", names: { nullifiers: ["file", "table"], paths: ["file", "table"] } });
      const { core: c, logs } = core(readsOf(database.db), { rest: [rest] });
      c.head(head, 10);
      await c.idle();
      expect(Object.keys(c.published().latest!.manifest.names)).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
      await follow(c, 11, head);
      expect(Object.keys(c.published().latest!.manifest.names)).toEqual(["nullifiers"]);
      expect(logs.join("\n")).toMatch(new RegExp(`mod-shielded-outputs is dropped at block ${gapHeight}: mod-shielded-outputs: block ${gapHeight} `));
      // The heights before the gap keep their names.
      expect(Object.keys(c.published().manifestAt(gapHeight - 1)!.manifest.names)).toContain("commitments");
      await c.close();
    } finally {
      await database.db.close();
    }
  });

  it("is what publishes commitments: without it the name is absent though the file's submodule started", async () => {
    const outputs = new StoredOutputs("without the table", [3, 1, 0, 2]);
    const database = await stored(outputs);
    try {
      const { core: c, logs } = core(readsOf(database.db), { without: true });
      c.head(outputs.head, 1);
      await c.idle();
      await follow(c, 2, outputs.head);
      expect(Object.keys(c.published().latest!.manifest.names)).toEqual([]);
      expect(logs.join("\n")).not.toMatch(/mod-shielded-commitments is absent/);
      expect(c.published().file("commitments")).toBeUndefined();
      await c.close();
    } finally {
      await database.db.close();
    }
  });
});
