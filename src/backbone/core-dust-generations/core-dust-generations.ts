/**
 * The core module `core-dust-generations`: every Dust first coin (`dust-initial-utxo`) and generation update
 * (`dust-generation-dtime-update`) of ledger 9 or later, as values. Each first coin is a Night output's first Dust coin
 * and comes with the generation record the same event appends to the generation tree, at the same index as the coin's
 * record; an update rewrites a record in place when its Night is spent. So these rows hold the generation tree, its
 * leaves and the records behind them, and the first coins a wallet finds its own among. No reader decodes ledger
 * bytes: the ledger adapter reads the values from the event with the block's own package (`LedgerEvent.dust`),
 * computing those the event does not carry (a first coin's commitment, a record's leaf), and `core-ledger-state` puts
 * them in its `ledger-events` item.
 *
 * It requires `ledger-events`, so it is off by default and cannot start mid-chain (`core-ledger-state` cannot). A block
 * of ledger 8 has no row: the fork to ledger 9 wiped the Dust state (`../dust-events.ts`). Each stored first coin's
 * generation index is checked against what `core-ledger-state` extracted of the same event.
 *
 * **What the ledger makes agree** within each event is checked here, before anything is stored, and a disagreement
 * fails the block, naming the event and the field ({@link generationDisagreements}): a first coin's record has its
 * coin's owner and initial nonce, and the coin's `seq` is 0; an update's record has a `dtime`, its path has the
 * generation tree's 32 entries, and its carried leaf is its record's hash. The adapter carries both sides of each
 * (`LedgerEvent.dust`) and does not check them, so a block that disagrees stops only a server that runs this module.
 *
 * **At `on-compute`** it puts the `block` item `dust-generations` ({@link DustGenerations}: the block's first coins and
 * updates, each in emission order, frozen), read with {@link dustGenerationsItemOf}. Each row holds what the tables
 * store: a first coin's values but its `seq` and its record's owner and nonce (its own), an update's but its path
 * length and computed leaf (its carried one), its `dtime` set. **At `on-db-write`** it writes each list in one
 * statement. **The tables** and the statements are in `./sql.ts`.
 *
 * The declaration ({@link CORE_DUST_GENERATIONS}) is a constant built over its rule. A negative control's build
 * composes its own with {@link coreDustGenerations}.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { BlockWriteHandle } from "../../db/api.js";
import { DUST_GENERATION_TREE_DEPTH, type DustFirstCoin, type DustGenerationUpdate } from "../../ledger/types.js";
import { type BlockContext, type DefinedModule, defineModule, type ModuleDeclaration } from "../../modules/declaration.js";
import { LEDGER_EVENTS_ITEM } from "../core-ledger-state/core-ledger-state.js";
import { DUST_EVENT_KINDS, type DustRow, dustEventAt, dustRowsOf } from "../dust-events.js";
import { DUST_GENERATIONS_MIGRATIONS, insertFirstCoinRows, insertUpdateRows } from "./sql.js";

/** The module's id. */
export const CORE_DUST_GENERATIONS_ID = "core-dust-generations";

/** The `block` (and `table`) item it provides. */
export const DUST_GENERATIONS_ITEM = "dust-generations";

/**
 * A first coin as the module stores it: its values but the three its check compares and the row leaves out (`seq`, 0;
 * `recordOwner` and `recordInitialNonce`, the coin's own), its transaction and its number among the transaction's
 * events.
 */
export type DustFirstCoinRow = DustRow<Omit<DustFirstCoin, "seq" | "recordOwner" | "recordInitialNonce">>;

/**
 * A generation update as the module stores it: its values but the two its check compares and the row leaves out
 * (`pathLength`, 32; `computedLeaf`, the carried leaf), its `dtime` set, its transaction and its number among the
 * transaction's events.
 */
export type DustGenerationUpdateRow = DustRow<
  Omit<DustGenerationUpdate, "pathLength" | "computedLeaf" | "dtime"> & { readonly dtime: bigint }
>;

/** A block's first coins and generation updates, as the module stores them (each with where its event is). */
export interface DustGenerations {
  readonly firstCoins: readonly DustFirstCoinRow[];
  readonly updates: readonly DustGenerationUpdateRow[];
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => Buffer.compare(a, b) === 0;

/**
 * What `dust`, a first coin's or an update's values, gives that the ledger never makes, one line per disagreement,
 * each naming the field as the package's event names it; none for an event as the ledger makes it (see the module
 * comment).
 */
export function generationDisagreements(dust: DustFirstCoin | DustGenerationUpdate): string[] {
  const found: string[] = [];
  if (dust.kind === "first-coin") {
    if (!sameBytes(dust.recordOwner, dust.owner)) found.push("generation.owner is not its output's owner");
    if (!sameBytes(dust.recordInitialNonce, dust.initialNonce)) found.push("generation.nonce is not its output's backingNight");
    if (dust.seq !== 0) found.push(`output.seq is not 0: ${dust.seq}`);
  } else {
    if (dust.dtime === null) found.push("update.annotation.dtime is the unspent Night's");
    if (dust.pathLength !== DUST_GENERATION_TREE_DEPTH) {
      found.push(`update.path does not have the generation tree's ${DUST_GENERATION_TREE_DEPTH} entries: ${dust.pathLength}`);
    }
    if (!sameBytes(dust.generationLeaf, dust.computedLeaf)) found.push("update.leafHash is not its record's hash");
  }
  return found;
}

/** Block `b`'s first coins and updates (see the module comment); throws for an event that disagrees with itself. */
export function dustGenerationsOf(b: BlockContext): DustGenerations {
  const firstCoins: DustFirstCoinRow[] = [];
  const updates: DustGenerationUpdateRow[] = [];
  for (const row of dustRowsOf(b, CORE_DUST_GENERATIONS_ID, ["first-coin", "generation-update"])) {
    const found = generationDisagreements(row);
    if (found.length > 0) {
      const at = dustEventAt(b.height, row, DUST_EVENT_KINDS[row.kind]);
      throw new Error(`${CORE_DUST_GENERATIONS_ID}: ${at}: the event disagrees with itself: ${found.join("; ")}`);
    }
    if (row.kind === "first-coin") {
      const { seq: _seq, recordOwner: _owner, recordInitialNonce: _nonce, ...stored } = row;
      firstCoins.push(Object.freeze(stored));
    } else {
      const { pathLength: _length, computedLeaf: _leaf, dtime, ...stored } = row;
      updates.push(Object.freeze({ ...stored, dtime: dtime as bigint }));
    }
  }
  return { firstCoins, updates };
}

/** The `dust-generations` item of `b`; throws a `TypeError` when it has none. */
export function dustGenerationsItemOf(b: BlockContext): DustGenerations {
  const item = b.items.get(DUST_GENERATIONS_ITEM) as Partial<DustGenerations> | undefined;
  if (!Array.isArray(item?.firstCoins) || !Array.isArray(item?.updates)) {
    throw new TypeError(
      `the block at height ${b.height} has no dust-generations item: ${CORE_DUST_GENERATIONS_ID} puts it at on-compute`,
    );
  }
  return item as DustGenerations;
}

/** Writes `generations`, block `height`'s: each list in one statement, none for an empty one. */
export async function writeGenerationRows(
  w: Pick<BlockWriteHandle, "execute">,
  height: bigint,
  generations: DustGenerations,
): Promise<void> {
  if (generations.firstCoins.length > 0) await insertFirstCoinRows(w, height, generations.firstCoins);
  if (generations.updates.length > 0) await insertUpdateRows(w, height, generations.updates);
}

/** The rule a negative control may replace (see the module comment). */
export interface CoreDustGenerationsOptions {
  /** The block's rows: {@link dustGenerationsOf}. */
  readonly rowsOf?: (b: BlockContext) => DustGenerations;
}

/**
 * `core-dust-generations` with `options`' rule (see the module comment): a core module that requires `ledger-events`
 * and `ledger-version`, provides `dust-generations` and cannot start mid-chain.
 */
export function coreDustGenerations(options: CoreDustGenerationsOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: CORE_DUST_GENERATIONS_ID,
    version: UMBRADB_VERSION,
    requires: [LEDGER_EVENTS_ITEM, "ledger-version"],
    provides: [
      {
        name: DUST_GENERATIONS_ITEM,
        lifetimes: ["block", "table"],
        table: { schema: "core_dust_generations", tables: ["first_coins", "updates"], kind: "append-only" },
      },
    ],
    startsMidChain: false,
    configSchema: z.object({}),
    migrations: DUST_GENERATIONS_MIGRATIONS.map(({ id, sql }) => ({ id, sql })),
    points: {
      async "on-compute"(_p, b, _read, out) {
        const { firstCoins, updates } = (options.rowsOf ?? dustGenerationsOf)(b);
        out.put(DUST_GENERATIONS_ITEM, Object.freeze({ firstCoins: Object.freeze([...firstCoins]), updates: Object.freeze([...updates]) }));
      },
      async "on-db-write"(_p, b, w) {
        await writeGenerationRows(w, b.height, dustGenerationsItemOf(b));
      },
    },
  });
}

/** `core-dust-generations` (see the module comment). */
export const CORE_DUST_GENERATIONS = coreDustGenerations();
