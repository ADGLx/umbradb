import { expect } from "vitest";
import { z } from "zod";
import type { BlockParsed } from "../../src/backbone/core-block-parsed/core-block-parsed.js";
import type { ModuleDeclaration } from "../../src/modules/declaration.js";
import { type Ledger, RAW } from "../ledger/adapter-fixtures.js";
import { type StoredOutput, storedOutputProblems, transactionOutputs, unstoredOutputProblems } from "../ledger/evidence-checks.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { type FoundTape, tapeTest } from "../tape/real/real-tapes.js";
import { committed, ingest } from "./ingest-harness.js";
import { cappedAt, LEDGER_CORE } from "./ledger-restart.js";
import { tapeSettings } from "./refcount-tapes.js";

/**
 * A zswap output's evidence and ciphertext as `core-ledger-state` stores them, on a recorded tape (`UMBRADB_TAPES`; the
 * test skipped by name without its tape): the tape replayed from genesis through the process with the ledger's core
 * modules on PostgreSQL and on PGlite, then, on each backend:
 * - every `zswap_outputs` row has its evidence kind, and its ciphertext exactly when the kind is `ciphertext` (the
 *   table's checks);
 * - each one is the transaction's own: the transaction that made it (the `block-parsed` item's bytes, kept by a watcher
 *   module for every block with a regular transaction) is read with the package of the block's ledger, its offers'
 *   outputs walked, and the output of the row's commitment must hold the stored ciphertext, or none for `none`
 *   (`../ledger/evidence-checks.ts`);
 * - the other way round, every output of every kept block's regular transactions whose offer's segment applied
 *   (`core_ledger_state.segment_results`) has exactly one stored row, and no other is stored for the transaction;
 * - no other ledger event table has an evidence or ciphertext column, so no other event carries either;
 * and the two backends' table digests (`core_digest.tables`) are equal.
 *
 * Not covered by a tape: an output stored from a block the ledger 9.1.0.1 package (`v9`) reads. No recorded tape
 * replays from genesis with it (Preprod's tape is ledger 8 throughout; the devnet's ledger 9 is runtime 2.1.0's
 * `v9-rc5`; the Mainnet and Preview tapes of that era start mid-chain). That package's events are checked on their
 * bytes, without the store (`../ledger/zswap-output-evidence.test.ts`), and the store is the same for every package.
 */

/** A replay of 10,001 heights, on a loaded machine. */
const REPLAY_MS = 3 * 3_600_000;

/** A block's transactions, as `block-parsed` gave them, with the ledger that parsed them. */
interface KeptBlock {
  readonly ledger: string;
  readonly transactions: readonly { readonly kind: "regular" | "system"; readonly bytes: Uint8Array }[];
}

/** The watcher module: keeps the transactions of each block with a regular transaction, whatever its events. */
function keeping(kept: Map<bigint, KeptBlock>): ModuleDeclaration {
  return {
    id: "evidence-tape-watch",
    version: "1.0.0",
    requires: ["block-parsed", "ledger-events"],
    provides: [],
    startsMidChain: true,
    configSchema: z.object({}),
    migrations: [],
    points: {
      async "on-compute"(_p, b) {
        const parsed = b.items.get("block-parsed") as BlockParsed;
        if (!parsed.transactions.some((transaction) => transaction.kind === "regular")) return;
        kept.set(b.height, {
          ledger: parsed.ledger,
          transactions: parsed.transactions.map((transaction) => ({ kind: transaction.kind, bytes: Uint8Array.from(transaction.bytes) })),
        });
      },
    },
  };
}

const OUTPUTS_SQL = `SELECT o.height::text AS height, o.tx_index::text AS tx, encode(o.commitment, 'hex') AS commitment,
  o.evidence, encode(o.ciphertext, 'hex') AS ciphertext FROM core_ledger_state.zswap_outputs o ORDER BY o.height, o.tx_index, o.event_index`;
const OTHERS_SQL = `SELECT (SELECT count(*) FROM core_ledger_state.zswap_inputs) + (SELECT count(*) FROM core_ledger_state.contract_deploys)
  + (SELECT count(*) FROM core_ledger_state.other_events) AS n`;
const APPLIED_SQL = `SELECT s.height::text AS height, s.tx_index::text AS tx, s.segment FROM core_ledger_state.segment_results s
  WHERE s.success ORDER BY s.height, s.tx_index, s.segment`;
const DIGESTS_SQL = `SELECT "schema" || '.' || "table" || '@' || height::text || ':' || encode(digest, 'hex') AS row
  FROM core_digest.tables ORDER BY "schema", "table"`;

/** What a replay on one backend gave. */
export interface EvidenceReplay {
  readonly backend: string;
  readonly status: Record<string, unknown>;
  /** The stored zswap outputs. */
  readonly outputs: readonly StoredOutput[];
  /** The problems the checks found (empty when every one holds). */
  readonly problems: readonly string[];
  /** The stored outputs by evidence kind. */
  readonly counts: Readonly<Record<string, number>>;
  /** The kept blocks, and the outputs of their regular transactions' applied offers. */
  readonly kept: { readonly blocks: number; readonly outputs: number };
  /** The rows of the other ledger event tables. */
  readonly others: number;
  /** `core_digest.tables`, one `schema.table@height:digest` each. */
  readonly digests: readonly string[];
}

/** Replays `found` from genesis to `last` on `backend` and checks its stored zswap outputs (see the module comment). */
export async function replayEvidence(found: FoundTape, backend: ProcessBackend, last: bigint): Promise<EvidenceReplay> {
  const kept = new Map<bigint, KeptBlock>();
  await backend.start();
  try {
    const db = await backend.database();
    const process = await ingest(db, cappedAt(found.read().records, last), {
      start: 0n,
      stop: last,
      core: LEDGER_CORE,
      user: [keeping(kept)],
      settings: tapeSettings(found),
    });
    let status;
    try {
      await committed(process, last, REPLAY_MS);
      status = process.handle.status() as unknown as Record<string, unknown>;
    } finally {
      await process.close();
    }
    const rows = await db.query(OUTPUTS_SQL);
    const problems: string[] = [];
    const outputs: StoredOutput[] = [];
    const others = Number((await db.query(OTHERS_SQL))[0]?.n);
    for (const row of rows) {
      const stored: StoredOutput = {
        height: BigInt(row.height as string),
        tx: Number(row.tx),
        commitment: row.commitment as string,
        evidence: row.evidence as string | null,
        ciphertext: row.ciphertext === null ? null : Uint8Array.from(Buffer.from(row.ciphertext as string, "hex")),
      };
      outputs.push(stored);
      const block = kept.get(stored.height);
      const transaction = block?.transactions[stored.tx];
      if (block === undefined || transaction === undefined || transaction.kind !== "regular") {
        problems.push(`the output ${stored.commitment} at ${stored.height}/${stored.tx}: no regular transaction kept for it`);
        continue;
      }
      problems.push(...storedOutputProblems(stored, transactionOutputs(RAW[block.ledger as Ledger], transaction.bytes)));
    }
    // The other way round: each kept block's applied outputs, each stored once.
    const applied = new Set((await db.query(APPLIED_SQL)).map((row) => `${String(row.height)}/${String(row.tx)}/${String(row.segment)}`));
    let appliedOutputs = 0;
    for (const [height, block] of kept) {
      block.transactions.forEach((transaction, tx) => {
        if (transaction.kind !== "regular") return;
        const theirs = transactionOutputs(RAW[block.ledger as Ledger], transaction.bytes);
        const isApplied = (segment: number) => applied.has(`${height}/${tx}/${segment}`);
        appliedOutputs += theirs.filter((output) => isApplied(output.segment)).length;
        const storedHere = outputs.filter((output) => output.height === height && output.tx === tx);
        problems.push(...unstoredOutputProblems({ height, tx }, theirs, isApplied, storedHere));
      });
    }
    const counts: Record<string, number> = { ciphertext: 0, public: 0, none: 0 };
    for (const output of outputs) counts[String(output.evidence)] = (counts[String(output.evidence)] ?? 0) + 1;
    const digests = (await db.query(DIGESTS_SQL)).map((row) => row.row as string);
    return { backend: backend.name, status, outputs, problems, counts, kept: { blocks: kept.size, outputs: appliedOutputs }, others, digests };
  } finally {
    await backend.stop();
  }
}

/** Registers the test of tape `name` (both backends, one after the other, then their digests compared). */
export function evidenceTapeTest(name: string, check?: (replay: EvidenceReplay) => void): void {
  tapeTest(
    name,
    `on ${name}, PostgreSQL and PGlite: every stored zswap output has its evidence, each the ciphertext (or none) its transaction holds, and every applied output is stored once; the two backends' digests agree`,
    async (found) => {
      const last = BigInt(found.tape.to);
      const replays: EvidenceReplay[] = [];
      for (const backend of PROCESS_BACKENDS) {
        const replay = await replayEvidence(found, backend, last);
        expect(replay.status, replay.backend).toMatchObject({ cursor: last, reason: null });
        expect(replay.problems, replay.backend).toEqual([]);
        expect(replay.outputs.length, replay.backend).toBeGreaterThan(0);
        expect(replay.counts.ciphertext, replay.backend).toBeGreaterThan(0);
        expect(replay.counts.public, replay.backend).toBe(0);
        expect(replay.kept.outputs, replay.backend).toBe(replay.outputs.length);
        check?.(replay);
        console.info(
          `zswap outputs on ${name} (${replay.backend}): ${replay.outputs.length} stored (${replay.counts.ciphertext} ciphertext, ` +
            `${replay.counts.none} none, ${replay.counts.public} public); ${replay.kept.outputs} applied outputs in ` +
            `${replay.kept.blocks} blocks with regular transactions; ${replay.others} other events`,
        );
        replays.push(replay);
      }
      const [first, ...rest] = replays as [EvidenceReplay, ...EvidenceReplay[]];
      expect(first.digests.some((row) => row.startsWith("core_ledger_state.zswap_outputs@"))).toBe(true);
      for (const replay of rest) {
        expect(replay.digests, `${replay.backend} against ${first.backend}`).toEqual(first.digests);
        expect(replay.outputs, `${replay.backend} against ${first.backend}`).toEqual(first.outputs);
      }
    },
    { timeoutMs: 2 * REPLAY_MS },
  );
}
