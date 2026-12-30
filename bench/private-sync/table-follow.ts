import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { arch, availableParallelism, cpus, loadavg, platform, release, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { load } from "../../src/private-sync/ipir-sp/index.js";
import {
  type BlockChanges,
  ModuleFollower,
  type NameOptions,
  type PublishedHeight,
  type RecordSource,
  type SourcePiece,
} from "../../src/private-sync/tables/follow/index.js";
import { allocationFor, IPIR_SP_1, NAMED_TABLES, NULLIFIER_RECORD, recordGeometry, recordsPerBlock, requestBytes } from "../../src/private-sync/tables/index.js";

/**
 * A chain block's work on a sync module's tables at the 10-million shapes (`npm run build:native` first):
 *
 * ```sh
 * npx tsx bench/private-sync/table-follow.ts --out results.json [--module mod-shielded|mod-dust|both] [--rate 2]
 * ```
 *
 * For each sync module alone: its tables built at the shapes of 10,000,000 records with the default chunk, from
 * synthetic records (a record's bytes are drawn from its key), on the CPU backend, on the main pool as at a start. The
 * names of records and groups but `nullifiers` start with their open block 1,000 records (or leaves) short of full,
 * their chunk set to the capacity of 10,000,000 records with the default chunk, so that the allocation is that one: the
 * shape the budget is for; `nullifiers` (33-byte records, by the entry's position) holds 10,000,000 with its default chunk. The time of
 * a chain block runs from `prepare` called to the height served.
 *
 * - `mod-shielded`: a usual block (one output, one nullifier, one leaf: one column block of each table); the block
 *   whose outputs fill the open block of `commitments` and start the next; blocks of 1,200 outputs, nullifiers and
 *   leaves.
 * - `mod-dust`: a usual block (one leaf of `paths`, one first coin and its generation leaf); 1 and 4 Nights spent (a
 *   first coin's last 4 bytes and its generation leaf rewritten in place, in other blocks than the open ones); every
 *   served block of `first-coins` and every half of `generation-paths` rewritten in one chain block.
 *
 * The same cases run again beside a steady stream of calls of 32 pseudo-random requests (`--rate` a second, open
 * loop, through the follower). The gate of this run: the usual block and the crossing block of each
 * module under 1 s (the budget). Every case's samples, median and largest, the split of a block's work (hints, packing,
 * the whole compile, the serve), the event loop's longest stall, each full build's time and the bytes the tables hold
 * are written to `--out`, with the machine, the date and the load before and after.
 */

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    module: { type: "string", default: "both" },
    records: { type: "string", default: "10000000" },
    rate: { type: "string", default: "2" },
    addon: { type: "string" },
  },
});
if (values.out === undefined) throw new Error("--out <file> is required");
const RATE = Number(values.rate);
const BUDGET_MS = 1000;
/** The target's records: the shapes are those of this many records with each name's default chunk. */
const TARGET = Number(values.records);
const p = IPIR_SP_1;

const loads = (): [number, number, number] => loadavg().map((l) => Math.round(l * 100) / 100) as [number, number, number];
const round1 = (ms: number): number => Math.round(ms * 10) / 10;
const median = (xs: readonly number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length / 2;
  return s.length === 0 ? Number.NaN : s.length % 2 === 1 ? s[Math.floor(m)]! : (s[m - 1]! + s[m]!) / 2;
};

/** A 32-bit mix of an integer (the finalizer of MurmurHash3): uniform enough for synthetic bytes. */
function mix(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85eb_ca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2_ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** `count` items of `size` bytes from key `first`, one buffer a piece: item k's bytes drawn from its key and `salt` alone. */
function bytesPiece(first: number, count: number, size: number, salt: number): Uint8Array[] {
  const buffer = new Uint8Array(count * size);
  for (let k = 0; k < count; k++) {
    let x = mix((first + k) ^ salt) || 1;
    for (let j = k * size, end = (k + 1) * size; j < end; j += 4) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      buffer[j] = x & 0xff;
      if (j + 1 < end) buffer[j + 1] = (x >>> 8) & 0xff;
      if (j + 2 < end) buffer[j + 2] = (x >>> 16) & 0xff;
      if (j + 3 < end) buffer[j + 3] = x >>> 24;
    }
  }
  return Array.from({ length: count }, (_, k) => buffer.subarray(k * size, (k + 1) * size));
}

const PIECE = 8192;

/** A synthetic source of `count` records or leaves of `size` bytes; the same at every height of the run. */
function bytesSource(count: number, size: number, salt: number): RecordSource {
  return {
    count: () => count,
    *read(_height, first, end) {
      for (let at = first; at < end; at += PIECE) yield bytesPiece(at, Math.min(PIECE, end - at), size, salt) as SourcePiece;
    },
  };
}

/** A name of the run: its options, and the shape of `--records` records with the default chunk it must be built at. */
interface Plan {
  readonly options: NameOptions;
  readonly expect: { rows: number; cols: number };
}

const named = (module: "mod-shielded" | "mod-dust", name: string) => NAMED_TABLES.find((t) => t.module === module && t.name === name)!;

/**
 * A name of records or groups at the target's allocation, its open block 1,000 records short of full: the count is the
 * blocks allocated less one, times the records of a block, less 1,000, and the chunk is the target's capacity, the first
 * multiple of it above the count.
 */
function nearEdge(module: "mod-shielded" | "mod-dust", name: string, records: number): { count: number; chunk: number; expect: { rows: number; cols: number }; perBlock: number } {
  const t = named(module, name);
  const target = allocationFor(p, t.recordBytes, { entries: records, chunk: t.defaultChunk });
  const perBlock = recordsPerBlock(recordGeometry(p, t.recordBytes), target.rows);
  const units = target.cols / p.ring / recordGeometry(p, t.recordBytes).blocksPerRecord;
  const count = (units - 1) * perBlock - 1000;
  return { count, chunk: target.capacity, expect: { rows: target.rows, cols: target.cols }, perBlock };
}

function plans(module: "mod-shielded" | "mod-dust"): { names: Plan[]; perBlock: Record<string, number> } {
  const groups = Math.ceil(TARGET / 256);
  const groupName = (name: string, source: RecordSource): Plan => {
    const t = named(module, name);
    const target = allocationFor(p, 8192, { entries: groups, chunk: t.defaultChunk });
    return {
      options: { name, layout: "groups", recordBytes: 8192, chunk: target.capacity, margin: 1, source },
      expect: { rows: target.rows, cols: target.cols },
    };
  };
  if (module === "mod-shielded") {
    const c = nearEdge(module, "commitments", TARGET);
    const n = named(module, "nullifiers");
    const b = allocationFor(p, NULLIFIER_RECORD.bytes, { entries: TARGET, chunk: n.defaultChunk });
    return {
      names: [
        { options: { name: "commitments", layout: "records", recordBytes: 98, chunk: c.chunk, margin: 1, source: bytesSource(c.count, 98, 1) }, expect: c.expect },
        {
          options: { name: "nullifiers", layout: "records", recordBytes: NULLIFIER_RECORD.bytes, chunk: n.defaultChunk, margin: 1, source: bytesSource(TARGET, NULLIFIER_RECORD.bytes, 2) },
          expect: { rows: b.rows, cols: b.cols },
        },
        groupName("paths", bytesSource(c.count, 32, 3)),
      ],
      perBlock: { commitments: c.perBlock },
    };
  }
  const f = nearEdge(module, "first-coins", TARGET);
  const d = named(module, "paths");
  const dust = allocationFor(p, 8192, { entries: groups, chunk: d.defaultChunk });
  return {
    names: [
      { options: { name: "paths", layout: "groups", recordBytes: 8192, chunk: d.defaultChunk, margin: 1, source: bytesSource(TARGET, 32, 4) }, expect: { rows: dust.rows, cols: dust.cols } },
      { options: { name: "first-coins", layout: "records", recordBytes: 64, chunk: f.chunk, margin: 1, source: bytesSource(f.count, 64, 5) }, expect: f.expect },
      groupName("generation-paths", bytesSource(f.count, 32, 6)),
    ],
    perBlock: { "first-coins": f.perBlock },
  };
}

/** The event loop's longest stall while `body` runs: the largest lateness of a 5 ms timer. */
async function stallOf<T>(body: () => Promise<T>): Promise<{ value: T; stallMs: number }> {
  let most = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    most = Math.max(most, now - last - 5);
    last = now;
  }, 5);
  try {
    const value = await body();
    return { value, stallMs: round1(Math.max(most, performance.now() - last - 5)) };
  } finally {
    clearInterval(timer);
  }
}

const ipir = load({ ...(values.addon === undefined ? {} : { path: values.addon }) });
const machine = {
  cpu: cpus()[0]?.model ?? "unknown",
  cores: availableParallelism(),
  memoryGB: Math.round(totalmem() / 2 ** 30),
  platform: platform(),
  arch: arch(),
  osRelease: release(),
  node: process.version,
  addon: ipir.about,
  pools: ipir.pools(),
};
const startedAt = new Date().toISOString();
console.log(`${startedAt} ${machine.cpu}, ${machine.cores} cores, load ${loads().join(" ")}`);

/** One chain block's measure. */
interface Sample {
  readonly totalMs: number;
  readonly prepareMs: number;
  readonly serveMs: number;
  readonly placeMs: number;
  readonly stallMs: number;
  readonly blocks: number;
  readonly compileMsSum: number;
  readonly compileMsMax: number;
  readonly hintsMsSum: number;
  readonly packingMsSum: number;
  readonly perName: Record<string, { blocks: number; compileMs: number }>;
}

function sampleOf(published: PublishedHeight, stallMs: number): Sample {
  const blocks = published.names.flatMap((n) => n.blocks);
  return {
    totalMs: round1(published.totalMs),
    prepareMs: round1(published.prepareMs),
    serveMs: round1(published.serveMs),
    placeMs: round1(published.names.reduce((s, n) => s + n.placeMs, 0)),
    stallMs,
    blocks: blocks.length,
    compileMsSum: round1(blocks.reduce((s, b) => s + b.compileMs, 0)),
    compileMsMax: round1(Math.max(0, ...blocks.map((b) => b.compileMs))),
    hintsMsSum: round1(blocks.reduce((s, b) => s + b.hintsMs, 0)),
    packingMsSum: round1(blocks.reduce((s, b) => s + b.packingMs, 0)),
    perName: Object.fromEntries(published.names.map((n) => [n.name, { blocks: n.blocks.length, compileMs: round1(n.blocks.reduce((s, b) => s + b.compileMs, 0)) }])),
  };
}

interface CaseResult {
  readonly module: string;
  readonly case: string;
  readonly calls: boolean;
  readonly samples: Sample[];
  readonly medianMs: number;
  readonly maxMs: number;
  readonly gated: boolean;
  readonly underBudget: boolean;
}

async function runModule(module: "mod-shielded" | "mod-dust") {
  const loadBefore = loads();
  const { names: planned, perBlock } = plans(module);
  const t0 = performance.now();
  const { value: follower, stallMs: startStall } = await stallOf(() => ModuleFollower.start({ engine: ipir, profile: p, names: planned.map((n) => n.options), pool: "main" }, 1));
  const startMs = round1(performance.now() - t0);
  const builds = Object.fromEntries(
    planned.map((n) => {
      const view = follower.view(n.options.name);
      if (view.rows !== n.expect.rows || view.capacity * p.ring !== n.expect.cols) {
        throw new Error(`${module} ${n.options.name}: built ${view.rows} × ${view.capacity * p.ring}, not the target's shape ${n.expect.rows} × ${n.expect.cols}`);
      }
      return [n.options.name, { rows: view.rows, cols: view.capacity * p.ring, served: view.cols / p.ring, count: view.count }];
    }),
  );
  const memory = follower.memory();
  console.log(`${module}: started in ${startMs} ms (event loop stalled at most ${startStall} ms); ${JSON.stringify(builds)}; ${(memory.total / 2 ** 30).toFixed(2)} GiB`);
  let height = 1;
  let salt = 1000;
  const counts = new Map(planned.map((n) => [n.options.name, follower.view(n.options.name).count]));
  const appended = (name: string, n: number, size: number): Uint8Array[] => {
    const at = counts.get(name)!;
    counts.set(name, at + n);
    return bytesPiece(at, n, size, salt++);
  };
  /** Keys of `first-coins`, one in each of `blocks` served blocks from block `from` (the last one held at most). */
  const spentKeys = (blocks: number, from = 0): number[] =>
    Array.from({ length: blocks }, (_, b) => Math.min((from + b) * perBlock["first-coins"]! + 777 * (b + 1), counts.get("first-coins")! - 1));
  const generationRows = module === "mod-dust" ? follower.view("generation-paths").rows : 0;
  const generationBlocks = module === "mod-dust" ? follower.view("generation-paths").cols / p.ring : 0;
  /** A generation leaf in block `block` of the generation table: a group of its unit, in the half the block is. */
  const leafIn = (block: number): number => {
    const unit = Math.floor(block / 2);
    const half = block % 2;
    return Math.min((unit * generationRows + 5) * 256 + half * 128 + 3, counts.get("generation-paths")! - 1);
  };
  const cases: { name: string; gated: boolean; repeat: number; changes: () => Record<string, BlockChanges> }[] =
    module === "mod-shielded"
      ? [
          { name: "usual block: one output, one nullifier, one leaf", gated: true, repeat: 7, changes: () => ({ commitments: { appended: appended("commitments", 1, 98) }, nullifiers: { appended: appended("nullifiers", 1, 33) }, paths: { appended: appended("paths", 1, 32) } }) },
          { name: "1,200 outputs filling the open block of commitments and starting the next", gated: true, repeat: 1, changes: () => ({ commitments: { appended: appended("commitments", 1200, 98) }, nullifiers: { appended: appended("nullifiers", 1200, 33) }, paths: { appended: appended("paths", 1200, 32) } }) },
          { name: "1,200 outputs, nullifiers and leaves", gated: false, repeat: 3, changes: () => ({ commitments: { appended: appended("commitments", 1200, 98) }, nullifiers: { appended: appended("nullifiers", 1200, 33) }, paths: { appended: appended("paths", 1200, 32) } }) },
        ]
      : [
          { name: "usual block: one leaf, one first coin and its generation leaf", gated: true, repeat: 7, changes: () => ({ paths: { appended: appended("paths", 1, 32) }, "first-coins": { appended: appended("first-coins", 1, 64) }, "generation-paths": { appended: appended("generation-paths", 1, 32) } }) },
          {
            name: "1 Night spent: a first coin and its generation leaf rewritten in place",
            gated: false,
            repeat: 5,
            changes: () => ({ "first-coins": { rewritten: spentKeys(1, 2).map((key) => ({ key, offset: 60, bytes: Uint8Array.of(1, 2, 3, 4) })) }, "generation-paths": { rewritten: [{ key: leafIn(2), offset: 0, bytes: bytesPiece(salt++, 1, 32, 9)[0]! }] } }),
          },
          {
            name: "4 Nights spent",
            gated: false,
            repeat: 3,
            changes: () => ({ "first-coins": { rewritten: spentKeys(4, 1).map((key) => ({ key, offset: 60, bytes: Uint8Array.of(5, 6, 7, 8) })) }, "generation-paths": { rewritten: [0, 2, 4, 6].map((b) => ({ key: leafIn(b), offset: 0, bytes: bytesPiece(salt++, 1, 32, 9)[0]! })) } }),
          },
          {
            name: "every served block of first-coins and every half of generation-paths rewritten in place",
            gated: false,
            repeat: 2,
            changes: () => ({
              "first-coins": { rewritten: spentKeys(follower.view("first-coins").cols / p.ring).map((key) => ({ key, offset: 60, bytes: Uint8Array.of(9, 9, 9, 9) })) },
              "generation-paths": { rewritten: Array.from({ length: generationBlocks }, (_, b) => ({ key: leafIn(b), offset: 0, bytes: bytesPiece(salt++, 1, 32, 9)[0]! })) },
            }),
          },
          { name: "1,200 leaves and 1,200 first coins filling the open block of first-coins", gated: true, repeat: 1, changes: () => ({ paths: { appended: appended("paths", 1200, 32) }, "first-coins": { appended: appended("first-coins", 1200, 64) }, "generation-paths": { appended: appended("generation-paths", 1200, 32) } }) },
        ];
  const results: CaseResult[] = [];
  for (const calls of [false, true]) {
    let callsMade = 0;
    let callsAnswered = 0;
    const answerMs: number[] = [];
    let stop = (): void => {};
    /** One call of 32 pseudo-random requests a name: the profile's magic, the table's setup and drawn words. */
    const callOf = new Map<string, Uint8Array>();
    for (const name of follower.names) {
      const rows = follower.view(name).rows;
      const each = requestBytes(p, rows);
      const call = new Uint8Array(32 * each);
      const setupId = ipir.setup(rows).setupId;
      for (let r = 0; r < 32; r++) {
        call.set(new TextEncoder().encode("RNQ3"), r * each);
        call.set(setupId, r * each + 4);
        for (let w = r * each + 36, n = 0; w < (r + 1) * each; w += 32, n++) {
          call.set(createHash("sha256").update(`${name}/${r}/${n}`).digest().subarray(0, Math.min(32, (r + 1) * each - w)), w);
        }
      }
      callOf.set(name, call);
    }
    const caller = calls
      ? new Promise<void>((resolve) => {
          const names = follower.names;
          let i = 0;
          const inFlight = new Set<Promise<void>>();
          const timer = setInterval(() => {
            const name = names[i++ % names.length]!;
            const due = performance.now();
            callsMade++;
            const one = follower.answer({ name, table: 0, height: follower.height }, callOf.get(name)!).then(
              () => {
                callsAnswered++;
                answerMs.push(performance.now() - due);
              },
              () => undefined,
            );
            inFlight.add(one);
            void one.finally(() => inFlight.delete(one));
          }, 1000 / RATE);
          stop = () => {
            clearInterval(timer);
            void Promise.all(inFlight).then(() => resolve());
          };
        })
      : Promise.resolve();
    if (calls) await new Promise((resolve) => setTimeout(resolve, 3000));
    for (const c of cases) {
      if (calls && c.repeat === 1) continue;
      const samples: Sample[] = [];
      for (let i = 0; i < c.repeat; i++) {
        const changes = c.changes();
        height++;
        const { value: published, stallMs } = await stallOf(async () => follower.publish(await follower.prepare(height, changes)));
        samples.push(sampleOf(published, stallMs));
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const totals = samples.map((s) => s.totalMs);
      const result: CaseResult = {
        module,
        case: c.name,
        calls,
        samples,
        medianMs: round1(median(totals)),
        maxMs: round1(Math.max(...totals)),
        gated: c.gated && !calls,
        underBudget: Math.max(...totals) < BUDGET_MS,
      };
      results.push(result);
      console.log(
        `${module}${calls ? ` beside ${RATE} calls a second` : ""}: ${c.name}: median ${result.medianMs} ms, largest ${result.maxMs} ms, ` +
          `blocks ${samples.map((s) => s.blocks).join(",")}, compile sum ${samples.map((s) => s.compileMsSum).join(",")} ms, serve ${samples.map((s) => s.serveMs).join(",")} ms, stall ${samples.map((s) => s.stallMs).join(",")} ms`,
      );
    }
    stop();
    await caller;
    if (calls) {
      results.push({
        module,
        case: `calls of 32 at ${RATE} a second, ${callsAnswered}/${callsMade} answered: median ${round1(median(answerMs))} ms, largest ${round1(Math.max(...answerMs))} ms`,
        calls,
        samples: [],
        medianMs: round1(median(answerMs)),
        maxMs: round1(Math.max(...answerMs)),
        gated: false,
        underBudget: true,
      });
      console.log(results.at(-1)!.case);
    }
  }
  const out = { module, loadBefore, loadAfter: loads(), startMs, startStallMs: startStall, builds, memory: follower.memory(), results };
  follower.close();
  return out;
}

const modules = values.module === "both" ? (["mod-shielded", "mod-dust"] as const) : [values.module as "mod-shielded" | "mod-dust"];
const runs = [];
for (const module of modules) runs.push(await runModule(module));
const gate = runs.flatMap((r) => r.results.filter((c) => c.gated).map((c) => ({ module: c.module, case: c.case, maxMs: c.maxMs, met: c.underBudget })));
const summary = { budgetMs: BUDGET_MS, gate, met: gate.every((g) => g.met) };
writeFileSync(values.out, `${JSON.stringify({ startedAt, endedAt: new Date().toISOString(), machine, summary, runs }, null, 2)}\n`);
console.log(`gate: ${summary.met ? "met" : "MISSED"} ${JSON.stringify(gate)}`);
