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
 * **What the tables leave out** is checked too, and a difference halts the block with `dust-generation-mismatch`
 * ({@link checkRecords}): the ledger creates every record with its Night unspent, so a first coin whose `dtime` is set
 * halts; and an update rewrites a record its first coin created, so the update's owner, initial nonce and Night value
 * must be its first coin's. That first coin is the one of the update's generation index among the block's own first
 * coins, else among the stored ones from the first height of the update's ledger era (a generation index is unique
 * within an era only: the fork that empties the Dust state numbers them from 0 again). An update with no first coin
 * there halts too. The era is read from `core_block_commit.runtimes` and kept as the eras helper's comment says
 * (`../core-block-commit/ledger-eras.ts`).
 *
 * **At `on-compute`** it puts the `block` item `dust-generations` ({@link DustGenerations}: the block's first coins and
 * updates, each in emission order, frozen), read with {@link dustGenerationsItemOf}. A first coin's row holds what its
 * table stores: its values but its `seq`, its record's owner and nonce (its own) and its `dtime` (null). An update's
 * holds its values but its path length and computed leaf (its carried one), its `dtime` set; its owner, initial nonce
 * and Night value are checked and not stored. **At `on-db-write`** it writes each list in one statement. **The tables**
 * and the statements are in `./sql.ts`.
 *
 * The declaration ({@link CORE_DUST_GENERATIONS}) is a constant built over its rule. A negative control's build
 * composes its own with {@link coreDustGenerations}.
 */

import { z } from "zod";
import { UMBRADB_VERSION } from "../../config/build.js";
import type { BlockWriteHandle, ReadHandle } from "../../db/api.js";
import { UmbraError } from "../../db/errors.js";
import { DUST_GENERATION_TREE_DEPTH, type DustFirstCoin, type DustGenerationUpdate, type LedgerName } from "../../ledger/types.js";
import { type BlockContext, type DefinedModule, defineModule, type ModuleDeclaration, type ProcessContext } from "../../modules/declaration.js";
import { ledgerVersionOf } from "../core-block-commit/core-block-commit.js";
import { LedgerEras } from "../core-block-commit/ledger-eras.js";
import { LEDGER_EVENTS_ITEM } from "../core-ledger-state/core-ledger-state.js";
import { DUST_EVENT_KINDS, type DustRow, dustEventAt, dustRowsOf } from "../dust-events.js";
import { DUST_GENERATIONS_MIGRATIONS, firstCoinsOf, insertFirstCoinRows, insertUpdateRows, type StoredRecordOwner } from "./sql.js";

/** The module's id. */
export const CORE_DUST_GENERATIONS_ID = "core-dust-generations";

/** The `block` (and `table`) item it provides. */
export const DUST_GENERATIONS_ITEM = "dust-generations";

/**
 * A first coin as the module stores it: its values but the four its checks compare and the row leaves out (`seq`, 0;
 * `recordOwner` and `recordInitialNonce`, the coin's own; `dtime`, null), where its event is.
 */
export type DustFirstCoinRow = DustRow<Omit<DustFirstCoin, "seq" | "recordOwner" | "recordInitialNonce" | "dtime">>;

/**
 * A generation update as the module keeps it: its values but the two its check compares and the row leaves out
 * (`pathLength`, 32; `computedLeaf`, the carried leaf), its `dtime` set, where its event is. Its `owner`,
 * `initialNonce` and `nightValue` are checked against its first coin's (`checkRecords`) and not stored.
 */
export type DustGenerationUpdateRow = DustRow<
  Omit<DustGenerationUpdate, "pathLength" | "computedLeaf" | "dtime"> & { readonly dtime: bigint }
>;

/** A block's first coin as {@link dustGenerationsOf} gives it: its row, and the `dtime` its event carried. */
type ComputedFirstCoin = DustFirstCoinRow & { readonly dtime: bigint | null };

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

/**
 * Block `b`'s first coins and updates (see the module comment), each first coin with the `dtime` its event carried for
 * {@link checkRecords}; throws for an event that disagrees with itself.
 */
export function dustGenerationsOf(b: BlockContext): ComputedGenerations {
  const firstCoins: ComputedFirstCoin[] = [];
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

/** A block's first coins and updates as {@link dustGenerationsOf} gives them. */
export interface ComputedGenerations {
  readonly firstCoins: readonly (DustFirstCoinRow & { readonly dtime: bigint | null })[];
  readonly updates: readonly DustGenerationUpdateRow[];
}

const hex = (bytes: Uint8Array): string => `0x${Buffer.from(bytes).toString("hex")}`;

/** A halt of block `height` with `dust-generation-mismatch`, naming the event and what differs. */
function mismatch(height: bigint, at: string, what: string, details: Record<string, unknown>): UmbraError {
  return new UmbraError("dust-generation-mismatch", `${CORE_DUST_GENERATIONS_ID}: ${at}: ${what}`, {
    module: CORE_DUST_GENERATIONS_ID,
    height,
    ...details,
  });
}

/**
 * Checks what the tables leave out (see the module comment): every first coin of `generations` has no `dtime`, and
 * every update's owner, initial nonce and Night value are its first coin's, found among the block's own first coins,
 * else by `stored` (the first coins stored from the update's era's first height, by generation index). Throws a
 * `dust-generation-mismatch` `UmbraError` naming the event and the field.
 */
export function checkRecords(height: bigint, generations: ComputedGenerations, stored: ReadonlyMap<bigint, StoredRecordOwner>): void {
  const own = new Map<bigint, StoredRecordOwner>();
  for (const coin of generations.firstCoins) {
    if (coin.dtime !== null) {
      const at = dustEventAt(height, coin, DUST_EVENT_KINDS["first-coin"]);
      throw mismatch(height, at, `the first coin of generation index ${coin.generationIndex} has dtime ${coin.dtime}, not the unspent Night's`, {
        generationIndex: coin.generationIndex,
      });
    }
    own.set(coin.generationIndex, coin);
  }
  for (const update of generations.updates) {
    const at = dustEventAt(height, update, DUST_EVENT_KINDS["generation-update"]);
    const first = own.get(update.generationIndex) ?? stored.get(update.generationIndex);
    if (first === undefined) {
      throw mismatch(height, at, `no first coin of generation index ${update.generationIndex} is in its ledger era`, {
        generationIndex: update.generationIndex,
      });
    }
    const differs: string[] = [];
    if (Buffer.compare(first.owner, update.owner) !== 0) differs.push(`owner ${hex(update.owner)}, its first coin's ${hex(first.owner)}`);
    if (Buffer.compare(first.initialNonce, update.initialNonce) !== 0) {
      differs.push(`initial nonce ${hex(update.initialNonce)}, its first coin's ${hex(first.initialNonce)}`);
    }
    if (first.nightValue !== update.nightValue) differs.push(`Night value ${update.nightValue}, its first coin's ${first.nightValue}`);
    if (differs.length > 0) {
      throw mismatch(height, at, `the update of generation index ${update.generationIndex} is not its first coin's record: ${differs.join("; ")}`, {
        generationIndex: update.generationIndex,
      });
    }
  }
}

/** The ledger eras each process holds at `on-compute` (see `../core-block-commit/ledger-eras.ts`). */
const ERAS = new WeakMap<ProcessContext, LedgerEras>();

/**
 * Block `b`'s first coins stored before it that its updates need, read through `read` (at h − 1) from the first height
 * of `b`'s ledger era; the process's eras are kept current with `b`.
 */
async function storedFirstCoins(
  p: ProcessContext,
  b: BlockContext,
  read: ReadHandle,
  generations: ComputedGenerations,
): Promise<Map<bigint, StoredRecordOwner>> {
  let eras = ERAS.get(p);
  if (!b.continues || eras === undefined) {
    eras = await LedgerEras.read(read);
    ERAS.set(p, eras);
  }
  eras.observe(b.height, ledgerVersionOf(b) as LedgerName);
  const own = new Set(generations.firstCoins.map((coin) => coin.generationIndex));
  const wanted = [...new Set(generations.updates.map((u) => u.generationIndex).filter((index) => !own.has(index)))];
  if (wanted.length === 0) return new Map();
  const eraStart = eras.eraStart(b.height);
  if (eraStart === undefined) throw new Error(`${CORE_DUST_GENERATIONS_ID}: no ledger era holds block ${b.height}`);
  return firstCoinsOf(read, wanted, eraStart);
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
  readonly rowsOf?: (b: BlockContext) => ComputedGenerations;
}

/**
 * `core-dust-generations` with `options`' rule (see the module comment): a core module that requires `ledger-events`,
 * `ledger-version` and `blocks` (its eras), provides `dust-generations` and cannot start mid-chain.
 */
export function coreDustGenerations(options: CoreDustGenerationsOptions = {}): DefinedModule<ModuleDeclaration> {
  return defineModule({
    id: CORE_DUST_GENERATIONS_ID,
    version: UMBRADB_VERSION,
    requires: [LEDGER_EVENTS_ITEM, "ledger-version", "blocks"],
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
      async "on-compute"(p, b, read, out) {
        const generations = (options.rowsOf ?? dustGenerationsOf)(b);
        checkRecords(b.height, generations, await storedFirstCoins(p, b, read, generations));
        const firstCoins = generations.firstCoins.map(({ dtime: _dtime, ...stored }) => Object.freeze(stored));
        out.put(DUST_GENERATIONS_ITEM, Object.freeze({ firstCoins: Object.freeze(firstCoins), updates: Object.freeze([...generations.updates]) }));
      },
      async "on-db-write"(_p, b, w) {
        await writeGenerationRows(w, b.height, dustGenerationsItemOf(b));
      },
    },
  });
}

/** `core-dust-generations` (see the module comment). */
export const CORE_DUST_GENERATIONS = coreDustGenerations();
