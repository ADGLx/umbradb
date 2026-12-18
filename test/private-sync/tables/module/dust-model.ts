import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AppendOnlyFile, type FileEdit, InPlaceFile, type PublicFile, RewrittenTailFile } from "../../../../src/private-sync/tables/files/index.js";
import type { BlockChanges, RecordSource, Rewrite, TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { type DustParameters, SPEND_CHUNK_ENTRIES } from "../../../../src/private-sync/tables/index.js";
import {
  type BlockFacts,
  type BuilderBlock,
  type BuilderBlockResult,
  type BuilderStart,
  type BuilderStarted,
  type ChainFacts,
  type FilesFrom,
  type NamePart,
  type ReadSource,
  type SubmoduleBuilder,
  type SubmoduleRegistration,
  SubmoduleRegistry,
  SyncModuleCore,
  type SyncModuleOptions,
} from "../../../../src/private-sync/tables/module/index.js";
import { StandInEngine } from "../follow/stand-in-engine.js";
import { NO_READS, TEST_PROFILE } from "./model.js";

/**
 * A Dust chain for the sync module's tests, drawn from a named stream. Per height from 1: 0 to 3 Dust spends, 0 to 2
 * first coins, and now and then a generation update that spends an earlier first coin's Night. A ledger era begins at
 * each of the model's era heights (`eras`, the first one where ledger 9 begins): heights before the first serve
 * nothing, and an era's files count positions and indexes from its first block, as the ledger's Dust state starts from
 * empty there. Its formats are the tests' own, not the ledger's or the spend file's: a spend entry is 9 drawn bytes, a
 * chunk of up to 4,096 of them is `TSPD`, its first entry's number and its count (u32 each, little-endian), then the
 * entries; a map entry is 4 drawn bytes; a first-coin record is 60 drawn bytes then its spent time (u32, all ones while
 * unspent); a change is the index and the new spent time (u32 each); a leaf is 32 drawn bytes, and a group's "root" is
 * the hash of its leaves, a tree's the hash of its group roots.
 */

const sha = (...parts: (string | number)[]): Buffer => createHash("sha256").update(parts.join("/")).digest();

/** `length` bytes drawn from `label`. */
function drawn(label: string, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let at = 0, i = 0; at < length; i++) {
    const block = sha(label, i);
    out.set(block.subarray(0, Math.min(32, length - at)), at);
    at += 32;
  }
  return out;
}

const concat = (parts: readonly Uint8Array[]): Uint8Array => Buffer.concat(parts);
const u32 = (value: number): Uint8Array => {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
};
const u64 = (value: number): Uint8Array => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
};

/** A spend chunk's header: `TSPD`, the first entry's number, the count. */
export const TEST_SPEND_HEADER_BYTES = 12;
/** A spend entry of the test format. */
export const TEST_SPEND_ENTRY_BYTES = 9;
/** A full chunk's bytes. */
export const TEST_FULL_CHUNK_BYTES = TEST_SPEND_HEADER_BYTES + SPEND_CHUNK_ENTRIES * TEST_SPEND_ENTRY_BYTES;
/** A first coin's spent time while its Night is unspent. */
export const UNSPENT = 0xffff_ffff;

/** A chunk of the test format holding `entries`, the first of which is entry `first` of the file. */
export function testSpendChunk(first: number, entries: readonly Uint8Array[]): Uint8Array {
  return concat([Buffer.from("TSPD"), u32(first), u32(entries.length), ...entries]);
}

/** What block h adds in an era. */
interface DustBlock {
  readonly spends: readonly Uint8Array[];
  readonly coins: readonly string[];
  readonly updates: readonly { readonly index: number; readonly spent: number }[];
  readonly commitments: readonly Uint8Array[];
}

/** A first coin as a height sees it. */
interface CoinState {
  readonly id: string;
  readonly spent: number;
  readonly version: number;
}

/** An era's events from its first block to a height. */
interface EraState {
  readonly spends: readonly Uint8Array[];
  readonly coins: readonly CoinState[];
  readonly changes: readonly Uint8Array[];
  readonly commitments: readonly Uint8Array[];
}

const EMPTY: EraState = Object.freeze({ spends: [], coins: [], changes: [], commitments: [] });

/** The test Dust chain's model (see the module comment). */
export class DustModel {
  readonly stream: string;
  /** The first heights of its eras, ascending: ledger 9 begins at the first. */
  readonly eras: readonly number[];
  /** Heights with this many spends in place of the drawn count. */
  readonly spendsAt: ReadonlyMap<number, number>;
  readonly #states = new Map<string, EraState>();

  constructor(stream: string, options: { readonly eras?: readonly number[]; readonly spendsAt?: ReadonlyMap<number, number> } = {}) {
    this.stream = stream;
    this.eras = options.eras ?? [0];
    this.spendsAt = options.spendsAt ?? new Map();
  }

  /** The genesis hash: block 0's. */
  get genesis(): string {
    return sha(this.stream, "block", 0).toString("hex");
  }

  /** The first block of the era `height` is in; undefined before the first era (ledger 8). */
  eraOf(height: number): number | undefined {
    let found: number | undefined;
    for (const first of this.eras) if (first <= height) found = first;
    return found;
  }

  /** What the module's chain facts say of `height`: its files' first block, or nothing served before ledger 9. */
  filesFrom(height: number): FilesFrom {
    const era = this.eraOf(height);
    return era === undefined ? { none: "the chain is in ledger 8, before the Dust it serves" } : { first: era };
  }

  /** What block `height` adds in the era that begins at `era`, given the era's state before it. */
  #block(era: number, height: number, before: EraState): DustBlock {
    if (height === 0) return { spends: [], coins: [], updates: [], commitments: [] };
    const at = sha(this.stream, "height", height);
    const spendCount = this.spendsAt.get(height) ?? at[0]! % 4;
    const spends = Array.from({ length: spendCount }, (_, k) => drawn(`${this.stream}/spend/${height}/${k}`, TEST_SPEND_ENTRY_BYTES));
    const coins = Array.from({ length: at[1]! % 3 }, (_, k) => `${height}/${k}`);
    const updates = before.coins.length > 0 && at[2]! % 3 === 0 ? [{ index: at.readUInt32LE(4) % before.coins.length, spent: 800_000_000 + height }] : [];
    const commitments = [
      ...coins.map((id) => drawn(`${this.stream}/commitment/${id}`, 32)),
      ...spends.map((_, k) => drawn(`${this.stream}/commitment/${height}/spend/${k}`, 32)),
    ];
    return { spends, coins, updates, commitments };
  }

  /** The era's events from its first block `era` to `height` (empty below it). */
  state(era: number, height: number): EraState {
    if (height < era) return EMPTY;
    const key = `${era}/${height}`;
    const known = this.#states.get(key);
    if (known !== undefined) return known;
    let state = EMPTY;
    let from = era;
    for (let h = height - 1; h >= era; h--) {
      const kept = this.#states.get(`${era}/${h}`);
      if (kept !== undefined) {
        state = kept;
        from = h + 1;
        break;
      }
    }
    for (let h = from; h <= height; h++) {
      const block = this.#block(era, h, state);
      const coins = [...state.coins, ...block.coins.map((id) => ({ id, spent: UNSPENT, version: 0 }))];
      const changes = [...state.changes];
      for (const u of block.updates) {
        const coin = coins[u.index]!;
        coins[u.index] = { id: coin.id, spent: u.spent, version: coin.version + 1 };
        changes.push(concat([u32(u.index), u32(u.spent)]));
      }
      state = { spends: [...state.spends, ...block.spends], coins, changes, commitments: [...state.commitments, ...block.commitments] };
      this.#states.set(`${era}/${h}`, state);
    }
    return state;
  }

  /** Block `height`'s additions in the era `era`. */
  block(era: number, height: number): DustBlock {
    return this.#block(era, height, this.state(era, height - 1));
  }

  mapEntry = (id: string): Uint8Array => drawn(`${this.stream}/coin/${id}`, 4);
  record = (coin: CoinState): Uint8Array => concat([drawn(`${this.stream}/record/${coin.id}`, 60), u32(coin.spent)]);
  leaf = (coin: CoinState): Uint8Array => drawn(`${this.stream}/generation/${coin.id}/${coin.version}`, 32);

  /** The spend file at `height` of the era: its chunks one after another. */
  spendFile(era: number, height: number): Uint8Array {
    const spends = this.state(era, height).spends;
    const chunks: Uint8Array[] = [];
    for (let first = 0; first < spends.length; first += SPEND_CHUNK_ENTRIES) chunks.push(testSpendChunk(first, spends.slice(first, first + SPEND_CHUNK_ENTRIES)));
    return concat(chunks);
  }

  /** The end of the spend file's last full chunk. */
  spendMark(era: number, height: number): number {
    return Math.floor(this.state(era, height).spends.length / SPEND_CHUNK_ENTRIES) * TEST_FULL_CHUNK_BYTES;
  }

  /** `spends-chunks`: each chunk's start, a u64 little-endian. */
  spendIndex(era: number, height: number): Uint8Array {
    const chunks = Math.ceil(this.state(era, height).spends.length / SPEND_CHUNK_ENTRIES);
    return concat(Array.from({ length: chunks }, (_, k) => u64(k * TEST_FULL_CHUNK_BYTES)));
  }

  /** The topic's bytes of `spends` for block `height`: one chunk of its entries alone, or none. */
  spendMessage(era: number, height: number): Uint8Array {
    const added = this.block(era, height).spends;
    return added.length === 0 ? new Uint8Array(0) : testSpendChunk(this.state(era, height - 1).spends.length, added);
  }

  mapFile(era: number, height: number): Uint8Array {
    return concat(this.state(era, height).coins.map((c) => this.mapEntry(c.id)));
  }

  changesFile(era: number, height: number): Uint8Array {
    return concat(this.state(era, height).changes);
  }

  generationLeaves(era: number, height: number): Uint8Array[] {
    return this.state(era, height).coins.map(this.leaf);
  }

  /** A file of the full groups' roots of `leaves`. */
  groupRoots(leaves: readonly Uint8Array[]): Uint8Array {
    return concat(Array.from({ length: Math.floor(leaves.length / 256) }, (_, g) => groupRoot(leaves, g)));
  }

  /** `root` and `openRoot` of a tree of `leaves`, in this model. */
  roots(leaves: readonly Uint8Array[]): { readonly root: string; readonly openRoot: string } {
    const open = Math.floor(leaves.length / 256);
    const groups = Array.from({ length: open + 1 }, (_, g) => groupRoot(leaves, g));
    return { root: createHash("sha256").update(concat(groups)).digest("hex"), openRoot: Buffer.from(groupRoot(leaves, open)).toString("hex") };
  }

  /** The bytes of `name`'s file at `height` of the era. */
  fileBytes(name: DustName | "spends-chunks", era: number, height: number): Uint8Array {
    switch (name) {
      case "spends":
        return this.spendFile(era, height);
      case "spends-chunks":
        return this.spendIndex(era, height);
      case "first-coins":
        return this.mapFile(era, height);
      case "first-coins-changes":
        return this.changesFile(era, height);
      case "paths":
        return this.groupRoots(this.state(era, height).commitments);
      case "generation-paths":
        return this.groupRoots(this.generationLeaves(era, height));
    }
  }

  /** The chain's facts: block h's hash and time (an hour a block from 2026-01-01), `globalTtl`, the Dust parameters, the eras. */
  chain(options: { readonly secondsPerBlock?: number; readonly parameters?: (height: number) => DustParameters } = {}): ChainFacts {
    const step = options.secondsPerBlock ?? 3600;
    const start = Date.UTC(2026, 0, 1) / 1000;
    return {
      block: async (height: number): Promise<BlockFacts> => ({ hash: sha(this.stream, "block", height).toString("hex"), time: start + height * step }),
      globalTtl: async () => 1_209_600,
      filesFrom: async (height: number) => this.filesFrom(height),
      dust: async (height: number) => options.parameters?.(height) ?? TEST_DUST_PARAMETERS,
    };
  }
}

/** The Dust parameters the test chain gives unless told otherwise. */
export const TEST_DUST_PARAMETERS: DustParameters = Object.freeze({ nightDustRatio: "5000000000", generationDecayRate: "8267", dustGracePeriodSeconds: "10800" });

function groupRoot(leaves: readonly Uint8Array[], group: number): Uint8Array {
  return createHash("sha256")
    .update(concat(leaves.slice(group * 256, (group + 1) * 256)))
    .digest();
}

/** The Dust names a test submodule may give. */
export type DustName = "spends" | "paths" | "first-coins" | "first-coins-changes" | "generation-paths";

/** How a test Dust submodule behaves. */
export interface DustSubmoduleOptions {
  readonly id: string;
  readonly names: Partial<Record<DustName, readonly NamePart[]>>;
  /** Its start throws. */
  readonly failStart?: boolean;
  /** Its `block` throws at this height. */
  readonly failAt?: number;
  /** Its start gives the file of `spends` without its index, `spends-chunks`. */
  readonly noIndex?: boolean;
}

/** What a start was given, as a test reads it back. */
export interface StartSeen {
  readonly height: number;
  readonly first: number;
  readonly folder: string;
}

/** A test submodule over the Dust model: its files written as a real one would write them, its records from the model. */
export class DustSubmodule implements SubmoduleBuilder {
  readonly model: DustModel;
  readonly options: DustSubmoduleOptions;
  files: Record<string, PublicFile> = {};
  /** The era's first block of the start running. */
  first = 0;
  starts: StartSeen[] = [];
  blocks: number[] = [];
  closed = 0;

  constructor(model: DustModel, options: DustSubmoduleOptions) {
    this.model = model;
    this.options = options;
  }

  get registration(): SubmoduleRegistration {
    return { id: this.options.id, names: this.options.names as Record<string, readonly NamePart[]>, builder: this };
  }

  #gives(name: DustName, part: NamePart): boolean {
    return this.options.names[name]?.includes(part) === true;
  }

  #names(): DustName[] {
    return Object.keys(this.options.names) as DustName[];
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    this.starts.push({ height: start.height, first: start.first, folder: start.folder });
    if (this.options.failStart === true) throw new Error(`${this.options.id} fails its start on purpose`);
    this.first = start.first;
    const options = { windowHeights: start.windowHeights };
    const files: Record<string, PublicFile> = {};
    const sources: Record<string, RecordSource> = {};
    for (const name of this.#names()) {
      if (this.#gives(name, "file")) {
        files[name] = await openFile(name, start.folder, options);
        // The spend file's index comes with it, from the same start (no manifest entry).
        if (name === "spends" && this.options.noIndex !== true) files["spends-chunks"] = await openFile("spends-chunks", start.folder, options);
      }
      if (this.#gives(name, "table")) sources[name] = this.source(name);
    }
    this.files = files;
    // Brought to the start's height in one write each: a start serves no earlier height.
    await this.#write(start.height);
    return {
      files,
      sources,
      fields: this.#fields(start.height),
      entriesBefore: async (name: string, height: number): Promise<number> => {
        const state = this.model.state(this.first, height - 1);
        return name === "spends" ? state.spends.length : state.coins.length;
      },
    };
  }

  /** The fields only the submodule knows at `height`. */
  #fields(height: number): Record<string, { entries?: number; leaves?: number; root?: string; openRoot?: string }> {
    const state = this.model.state(this.first, height);
    const fields: Record<string, { entries?: number; leaves?: number; root?: string; openRoot?: string }> = {};
    if (this.options.names.spends !== undefined) fields.spends = { entries: state.spends.length };
    if (this.options.names.paths !== undefined) fields.paths = { leaves: state.commitments.length, ...this.model.roots(state.commitments) };
    if (this.options.names["generation-paths"] !== undefined) fields["generation-paths"] = this.model.roots(this.model.generationLeaves(this.first, height));
    return fields;
  }

  /** Writes every file it gives to `height`, a file that holds it already left as it is. */
  async #write(height: number): Promise<void> {
    const m = this.model;
    for (const [name, file] of Object.entries(this.files)) {
      if (file.height !== undefined && file.height >= height) continue;
      const want = m.fileBytes(name as DustName | "spends-chunks", this.first, height);
      if (file instanceof RewrittenTailFile) {
        await file.rewriteTail(height, want.subarray(file.mark), m.spendMark(this.first, height));
      } else if (file instanceof InPlaceFile) {
        await file.write(height, changedSlots(await file.read(0, file.size), want));
      } else {
        await (file as AppendOnlyFile).append(height, want.subarray(file.size));
      }
    }
  }

  /** The records of `name`'s table, as the stored rows give them at a height. */
  source(name: DustName): RecordSource {
    const m = this.model;
    const items = (height: number): Uint8Array[] => {
      const state = m.state(this.first, height);
      if (name === "first-coins") return state.coins.map(m.record);
      if (name === "paths") return [...state.commitments];
      return state.coins.map(m.leaf);
    };
    return {
      count: (height: number) => items(height).length,
      read: (height: number, first: number, end: number) => [items(height).slice(first, end)],
    };
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    const { height } = block;
    this.blocks.push(height);
    if (this.options.failAt === height) throw new Error(`${this.options.id} fails at block ${height} on purpose`);
    const m = this.model;
    await this.#write(height);
    const added = m.block(this.first, height);
    const before = m.state(this.first, height - 1);
    const changes: Record<string, BlockChanges> = {};
    const message: Record<string, Uint8Array> = {};
    for (const name of this.#names()) {
      if (this.#gives(name, "file")) {
        if (name === "spends") message.spends = m.spendMessage(this.first, height);
        if (name === "first-coins") message["first-coins"] = concat(added.coins.map(m.mapEntry));
        if (name === "first-coins-changes") message["first-coins-changes"] = m.changesFile(this.first, height).subarray(before.changes.length * 8);
      }
      if (!this.#gives(name, "table")) continue;
      if (name === "paths") changes.paths = { appended: added.commitments };
      if (name === "first-coins") {
        changes["first-coins"] = {
          appended: added.coins.map((id) => m.record({ id, spent: UNSPENT, version: 0 })),
          rewritten: added.updates.map((u): Rewrite => ({ key: u.index, offset: 60, bytes: u32(u.spent) })),
        };
      }
      if (name === "generation-paths") {
        const after = m.state(this.first, height).coins;
        changes["generation-paths"] = {
          appended: added.coins.map((id) => m.leaf({ id, spent: UNSPENT, version: 0 })),
          rewritten: added.updates.map((u): Rewrite => ({ key: u.index, offset: 0, bytes: m.leaf(after[u.index]!) })),
        };
      }
    }
    return { changes, message, fields: this.#fields(height) };
  }

  async close(): Promise<void> {
    this.closed++;
    const files = Object.values(this.files);
    this.files = {};
    for (const file of files) await file.close();
  }
}

/** Opens `name`'s file in the class its kind needs. */
async function openFile(name: string, folder: string, options: { readonly windowHeights: number }): Promise<PublicFile> {
  if (name === "spends") return RewrittenTailFile.open(folder, name, options);
  if (name === "generation-paths") return InPlaceFile.open(folder, name, options);
  return AppendOnlyFile.open(folder, name, options);
}

/** The edits that turn `have` into `want` (never shorter), slot by slot of 32 bytes. */
function changedSlots(have: Uint8Array, want: Uint8Array): FileEdit[] {
  const edits: FileEdit[] = [];
  for (let at = 0; at < want.length; at += 32) {
    const slot = want.subarray(at, at + 32);
    if (at + 32 > have.length || !Buffer.from(have.subarray(at, at + 32)).equals(slot)) edits.push({ offset: at, bytes: slot });
  }
  return edits;
}

/** Every Dust name in one submodule, each with all its parts (`spends` with its index, `spends-chunks`). */
export const ALL_DUST_NAMES: DustSubmoduleOptions["names"] = {
  spends: ["file"],
  paths: ["file", "table"],
  "first-coins": ["file", "table"],
  "first-coins-changes": ["file"],
  "generation-paths": ["file", "table"],
};

/** Chunks small enough for the test profile. */
export const TEST_DUST_CHUNKS: Readonly<Record<string, number>> = Object.freeze({ paths: 8, "first-coins": 2000, "generation-paths": 8 });

/** What a test's `mod-dust` core is made with. */
export interface DustCoreSetup {
  readonly model: DustModel;
  readonly submodules: readonly DustSubmodule[];
  readonly folder: string;
  readonly engine?: TableEngine;
  /** A folder per era, `era-<first>`, inside `folder`. */
  readonly eraFolders?: boolean;
  readonly startWithin?: number;
  readonly windowHeights?: number;
  readonly reads?: ReadSource;
  readonly chain?: ChainFacts;
}

/** A test core: `mod-dust` over the model's chain and the stand-in engine, its lines kept in `logs`. */
export function makeDustCore(setup: DustCoreSetup): { readonly core: SyncModuleCore; readonly logs: string[]; readonly registry: SubmoduleRegistry } {
  const registry = new SubmoduleRegistry("mod-dust");
  for (const s of setup.submodules) registry.register(s.registration);
  const logs: string[] = [];
  const options: SyncModuleOptions = {
    module: "mod-dust",
    prefix: "/dust",
    genesis: setup.model.genesis,
    folder: setup.folder,
    engine: setup.engine ?? new StandInEngine({ profile: TEST_PROFILE }),
    registry,
    reads: setup.reads ?? NO_READS,
    chain: setup.chain ?? setup.model.chain(),
    profile: TEST_PROFILE,
    chunks: TEST_DUST_CHUNKS,
    log: (line) => logs.push(line),
    ...(setup.eraFolders === true ? { folderOf: async (first: number) => join(setup.folder, `era-${first}`) } : {}),
    ...(setup.startWithin === undefined ? {} : { startWithin: setup.startWithin }),
    ...(setup.windowHeights === undefined ? {} : { windowHeights: setup.windowHeights }),
  };
  return { core: new SyncModuleCore(options), logs, registry };
}

/** A temporary folder, removed by `done`. */
export function dustFolder(): { readonly path: string; done(): void } {
  const path = mkdtempSync(join(tmpdir(), "umbradb-dust-module-"));
  return { path, done: () => rmSync(path, { recursive: true, force: true }) };
}
