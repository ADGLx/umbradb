import type { DustFirstCoin, LedgerEvent } from "../../src/ledger/types.js";
import type { BlockContext } from "../../src/modules/declaration.js";
import { inMemoryBlock } from "../../src/runner/in-memory-source.js";
import { fromHex } from "../ledger/adapter-fixtures.js";
import { adapterEventOf, type DustFixture, type FixtureEvent } from "../ledger/dust-event-checks.js";

/**
 * Blocks for the Dust modules' tests (`./core-dust-generations.test.ts`, `./core-dust-spends.test.ts`): a block context
 * whose `ledger-events` item holds a fixture block's Dust events as the ledger adapter reads them, each at the place
 * the chain gave it (its number among its transaction's ledger events), and a read of the stored rows a module checks
 * a block against.
 */

/** An event of another kind, standing where a stored block had an event the fixture does not hold. */
export function otherEvent(transaction: number): LedgerEvent {
  return {
    transaction,
    kind: "zswap-input",
    logicalSegment: 0,
    physicalSegment: 0,
    bytes: Uint8Array.of(0),
    nullifier: new Uint8Array(32),
    commitment: null,
    treeIndex: null,
    contractAddress: null,
    evidence: null,
    ciphertext: null,
    dust: null,
  };
}

/**
 * The `ledger-events` item of `fixture`'s block at `height`: each of its Dust events read by the package of its ledger
 * (`v9` for ledger 9), with events of another kind before it so that its number in its transaction is the stored one.
 */
export function ledgerEventsAt(fixture: DustFixture, height: number): LedgerEvent[] {
  const stored = fixture.events.filter((event) => event.height === height);
  if (stored.length === 0) throw new Error(`${fixture.network} has no Dust event at ${height}`);
  const byPlace = new Map(stored.map((event) => [`${event.txIndex}/${event.eventIndex}`, event]));
  const events: LedgerEvent[] = [];
  for (const transaction of [...new Set(stored.map((event) => event.txIndex))].sort((a, b) => a - b)) {
    const last = Math.max(...stored.filter((event) => event.txIndex === transaction).map((event) => event.eventIndex));
    for (let index = 0; index <= last; index++) {
      const event = byPlace.get(`${transaction}/${index}`);
      events.push(event === undefined ? otherEvent(transaction) : readEvent(event));
    }
  }
  return events;
}

/**
 * `events`, a block's `ledger-events` item, with `replacement` in place of the event at `place` (its transaction, and
 * its number among that transaction's events); throws when the block has none there.
 */
export function withEventAt(
  events: readonly LedgerEvent[],
  place: { readonly txIndex: number; readonly eventIndex: number },
  replacement: LedgerEvent,
): LedgerEvent[] {
  const numbers = new Map<number, number>();
  let found = false;
  const replaced = events.map((event) => {
    const index = numbers.get(event.transaction) ?? 0;
    numbers.set(event.transaction, index + 1);
    if (event.transaction !== place.txIndex || index !== place.eventIndex) return event;
    found = true;
    return replacement;
  });
  if (!found) throw new Error(`no event ${place.txIndex}/${place.eventIndex} in the block`);
  return replaced;
}

/** A fixture event as the adapter of its ledger gives it. */
export function readEvent(event: FixtureEvent): LedgerEvent {
  return adapterEventOf(event.ledger === "v8" ? "v8" : "v9", fromHex(event.bytes), event.kind, event.txIndex);
}

/** A block context at `height` whose items are `ledger-events` and `ledger-version`, and any others given. */
export function dustBlock(height: number | bigint, events: readonly LedgerEvent[] | undefined, ledger: string, items: Record<string, unknown> = {}): BlockContext {
  const map = new Map<string, unknown>(Object.entries({ "ledger-version": ledger, ...items }));
  if (events !== undefined) map.set("ledger-events", events);
  return Object.freeze({ ...inMemoryBlock(BigInt(height)), items: map, settings: {}, active: () => true, continues: false });
}

/** Records the statements a write sends. */
export function recordingWriter(): { readonly statements: { sql: string; params: unknown[] }[]; execute(sql: string, params?: unknown[]): Promise<number> } {
  const statements: { sql: string; params: unknown[] }[] = [];
  return {
    statements,
    execute: async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      return 1;
    },
  };
}

/**
 * A read at block `height` − 1 as `core-dust-generations`' `on-compute` makes it, on a chain whose stored blocks begin
 * at `eraStart`, all of ledger 9, holding the first coins `fixture` has from `eraStart` to `height` − 1: the stored
 * bounds, the runtimes row and the first coins asked by generation index. `queries` records each statement.
 */
export function eraRead(fixture: DustFixture, eraStart: number, height: number): { readonly height: bigint; readonly queries: string[]; query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]> } {
  const queries: string[] = [];
  return {
    height: BigInt(height - 1),
    queries,
    async query(sql: string, params: unknown[] = []) {
      queries.push(sql);
      if (sql.includes("min(height) AS low")) return [{ low: BigInt(eraStart), high: BigInt(height - 1) }];
      if (sql.includes("FROM core_block_commit.runtimes")) return [{ height: BigInt(eraStart), ledger_version: "v9" }];
      if (sql.includes("FROM core_dust_generations.first_coins")) {
        const [indexes, from] = params as [bigint[], bigint];
        return fixture.events
          .filter((event) => event.kind === "dust-initial-utxo" && event.ledger === "v9" && event.height >= Number(from) && event.height < height)
          .map((event) => readEvent(event).dust as DustFirstCoin)
          .filter((coin) => indexes.includes(coin.generationIndex))
          .map((coin) => ({ generation_index: coin.generationIndex, owner: coin.owner, initial_nonce: coin.initialNonce, night_value: coin.nightValue }));
      }
      throw new Error(`the era read has no answer for ${sql}`);
    },
  };
}
