import { afterAll, beforeAll, describe, expect } from "vitest";
import { CORE_UNSHIELDED } from "../../src/backbone/core-unshielded/core-unshielded.js";
import { readTapeEvents } from "../../tools/tape/chain-events.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../runner/process-backends.js";
import { MANIFEST, tapeTest } from "../tape/real/real-tapes.js";
import { rowDifferences, synced, TAPE_MS } from "./chain-tables-real.js";
import { LEDGER_CORE } from "./ledger-restart.js";

/**
 * `Midnight::UnshieldedTokens` is not stored as an event, because `core_unshielded.outputs` holds what it reports. On
 * each recorded tape from genesis, synced on PGlite with the ledger's core modules and `core-unshielded` (skipped by
 * its tape's name when `UMBRADB_TAPES` does not hold it):
 * - no `UnshieldedTokens` event is stored, in any table;
 * - for each canonical block and each extrinsic, the outputs its transaction created and spent are exactly those of
 *   the extrinsic's `UnshieldedTokens` event, decoded from the tape with the block's own metadata and read here field
 *   by field: intent hash, output number, owner, token type and value. A transaction is paired with its extrinsic by
 *   `phase_index`; block 0's transactions are the genesis state's, which no event reports.
 */

const backend = PROCESS_BACKENDS.find((candidate) => candidate.kind === "pglite") as ProcessBackend;

type Loose = any;
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** One output of an extrinsic's change: where, which output, and its owner, token type and value, as text. */
const changeOf = (height: bigint | string, phase: number | string, utxo: Loose): string =>
  `${height}:${phase}:${hex(utxo.intent_hash)}:${utxo.output_no}:${hex(utxo.address)}:${hex(utxo.token_type)}:${utxo.value}`;

const OUTPUT_COLUMNS =
  "encode(o.intent_hash, 'hex') AS intent_hash, o.output_no, encode(o.owner, 'hex') AS address, " +
  "encode(o.token_type, 'hex') AS token_type, o.value::text AS value";

/** The stored changes of `kind`, as {@link changeOf} gives them, for transactions an extrinsic applied. */
async function storedChanges(
  db: { query(sql: string): Promise<Record<string, unknown>[]> },
  kind: "created" | "spent",
) {
  const [height, tx] = kind === "created" ? ["o.height", "o.tx_index"] : ["o.spent_height", "o.spent_tx_index"];
  const rows = await db.query(
    `SELECT ${height}::text AS height, t.phase_index, ${OUTPUT_COLUMNS} FROM core_unshielded.outputs o
     JOIN core_block_parsed.transactions t ON t.height = ${height} AND t.tx_index = ${tx}
     WHERE t.phase_index IS NOT NULL`,
  );
  const unplaced = await db.query(
    `SELECT ${height}::text AS height FROM core_unshielded.outputs o
     JOIN core_block_parsed.transactions t ON t.height = ${height} AND t.tx_index = ${tx}
     WHERE t.phase_index IS NULL AND ${height} > 0`,
  );
  const changes = rows.map((row) =>
    [row.height, row.phase_index, row.intent_hash, row.output_no, row.address, row.token_type, row.value].join(":"),
  );
  return { changes: changes.sort(), unplaced: unplaced.length };
}

describe.runIf(MANIFEST.tapes.length > 0)(
  "core_unshielded.outputs against the UnshieldedTokens events of the recorded tapes, on PGlite (UMBRADB_TAPES)",
  () => {
    beforeAll(() => backend.start(), 180_000);
    afterAll(() => backend.stop(), 60_000);

    for (const tape of MANIFEST.tapes.filter((candidate) => candidate.from === 0)) {
      tapeTest(
        tape.name,
        `${tape.name}: each extrinsic's created and spent outputs are its UnshieldedTokens event's, which is stored nowhere`,
        async (found) => {
          const db = await backend.database();
          await synced(db, found, [...LEDGER_CORE, CORE_UNSHIELDED]);

          const canonical = new Map(
            (
              await db.query("SELECT height::text AS height, encode(hash, 'hex') AS hash FROM core_block_commit.blocks")
            ).map((row) => [row.height as string, `0x${row.hash as string}`]),
          );
          const want: Record<"created" | "spent", string[]> = { created: [], spent: [] };
          let events = 0;
          for (const block of await readTapeEvents(found.read().records)) {
            if (canonical.get(`${block.height}`) !== block.hash) continue;
            for (const event of block.chainEvents) {
              if (event.pallet !== "Midnight" || event.name !== "UnshieldedTokens") continue;
              events++;
              const fields = event.fields as Loose;
              for (const kind of ["created", "spent"] as const) {
                for (const utxo of fields[kind])
                  want[kind].push(changeOf(block.height, event.phaseIndex as number, utxo));
              }
            }
          }
          const kinds = (tape.notes as { readonly eventKinds?: Readonly<Record<string, number>> } | undefined)
            ?.eventKinds;
          expect(events).toBe(kinds?.["Midnight.UnshieldedTokens"] ?? 0);

          for (const kind of ["created", "spent"] as const) {
            const { changes, unplaced } = await storedChanges(db, kind);
            expect(unplaced, `${kind} by a transaction no extrinsic placed`).toBe(0);
            expect(rowDifferences(changes, want[kind].sort()), kind).toEqual([]);
          }
          const stored = await db.query(
            "SELECT count(*)::int AS n FROM core_chain_events.other_events WHERE pallet = 'Midnight' AND name = 'UnshieldedTokens'",
          );
          expect(stored[0]?.n).toBe(0);
        },
        { timeoutMs: TAPE_MS },
      );
    }
  },
);
