/**
 * The cells one chain block writes into a name's tables, and the column blocks it changes: a pure function of the
 * name's layout now and the block's changes.
 *
 * - Every appended record or leaf and every rewrite becomes runs of cells (`../cells.ts`), grouped per table and
 *   column block, each block's runs in order (appends first, then rewrites). A nullifier's record is a record like any
 *   other, its key its entry's position in the nullifier file.
 * - Every table of a name serves the same blocks: those holding records in its fullest table. When that count grows,
 *   every table serves the new blocks, compiled with their runs or as zeros, so a call's answers stay one length.
 * - A block changed is a block with runs or a block newly served. A table that received nothing has no work.
 * - When the allocation does not hold the block's records (a table's records past its capacity), the plan says so
 *   (`full`): the block belongs on another layout.
 */

import { type CellRun, joinedRuns, leafRuns, recordRuns, rewriteRuns } from "../cells.js";
import { servedCols } from "../capacity.js";
import { GROUP_LEAVES, LEAF_BYTES, recordsInTable } from "../placement.js";
import { checkCount, type Profile } from "../profile.js";
import { capacityOf, recordGeometry } from "../shape.js";
import type { BlockChanges } from "./source.js";

/** How a name's records lie: by key, or groups of 256 leaves by group. */
export type NameLayout = "records" | "groups";

/** A name's tables as they are, as the planner reads them. */
export interface NameState {
  readonly layout: NameLayout;
  readonly recordBytes: number;
  readonly tables: number;
  readonly rows: number;
  /** Column blocks allocated in each table. */
  readonly capacity: number;
  /** Records (`records`) or leaves (`groups`). */
  readonly count: number;
  /** Column blocks served in each table. */
  readonly served: number;
}

/** One column block's work: the runs written into it, in order (none for a block newly served with no record). */
export interface BlockWork {
  readonly block: number;
  readonly runs: readonly CellRun[];
}

/** One table's changed blocks, in increasing order. */
export interface TableWork {
  readonly table: number;
  readonly blocks: readonly BlockWork[];
}

/** What a chain block does to a name whose allocation holds it. */
export interface BlockPlan {
  readonly kind: "fits";
  /** Records or leaves after it. */
  readonly count: number;
  /** Column blocks served in each table after it. */
  readonly served: number;
  /** The tables with work, in order; a table with none is left out. */
  readonly tables: readonly TableWork[];
}

/** A chain block whose records the allocation does not hold: `count` is what the name holds after it. */
export interface FullPlan {
  readonly kind: "full";
  readonly count: number;
}

/** The group records of a tree of `leaves` leaves. */
export const groupsOfLeaves = (leaves: number): number => Math.ceil(leaves / GROUP_LEAVES);

/** The records of one table at the allocation (groups for a group table); a whole name's room is that times N. */
export function recordsPerTable(profile: Profile, state: Pick<NameState, "recordBytes" | "rows" | "capacity">): number {
  const g = recordGeometry(profile, state.recordBytes);
  return capacityOf(profile, g, { rows: state.rows, cols: state.capacity * profile.ring });
}

const allocationOf = (profile: Profile, state: NameState) => ({ tables: state.tables, rows: state.rows, cols: state.capacity * profile.ring });

/** The column blocks served in each table of a name of these records (never fewer than now). */
export function servedAfter(profile: Profile, state: NameState, count: number): number {
  const cols = servedCols(profile, state.recordBytes, allocationOf(profile, state), state.layout === "groups" ? groupsOfLeaves(count) : count);
  return Math.max(state.served, cols / profile.ring);
}

/** Every run of a chain block's changes on a name, and what the name holds after it; `undefined` when it does not fit. */
function runsOf(profile: Profile, state: NameState, changes: BlockChanges): { runs: CellRun[]; count: number } | undefined {
  const appended = changes.appended ?? [];
  const rewritten = changes.rewritten ?? [];
  const layout = { rows: state.rows, tables: state.tables };
  const runs: CellRun[] = [];
  let count = state.count;
  const after = state.count + appended.length;
  const records = state.layout === "groups" ? groupsOfLeaves(after) : after;
  if (recordsInTable(records, state.tables, 0) > recordsPerTable(profile, state)) return undefined;
  for (const bytes of appended) {
    if (state.layout === "groups") {
      if (bytes.length !== LEAF_BYTES) throw new RangeError(`a leaf is ${LEAF_BYTES} bytes, got ${bytes.length}`);
      runs.push(...leafRuns(profile, layout, count, bytes));
    } else {
      runs.push(...recordRuns(profile, state.recordBytes, layout, count, bytes));
    }
    count++;
  }
  for (const r of rewritten) {
    checkCount(r.key, "a rewritten key");
    if (r.key >= count) throw new RangeError(`a rewrite of ${state.layout === "groups" ? "leaf" : "record"} ${r.key}, past the ${count} the name holds`);
    runs.push(
      ...(state.layout === "groups"
        ? leafRuns(profile, layout, r.key, r.bytes, r.offset)
        : rewriteRuns(profile, state.recordBytes, layout, r.key, r.offset, r.bytes)),
    );
  }
  return { runs, count };
}

/** The work of one chain block's changes on a name: its runs per table and block, or `full`. */
export function planBlock(profile: Profile, state: NameState, changes: BlockChanges): BlockPlan | FullPlan {
  const written = runsOf(profile, state, changes);
  if (written === undefined) return { kind: "full", count: state.count + (changes.appended ?? []).length };
  const { runs, count } = written;
  const served = servedAfter(profile, state, count);
  const byTable = new Map<number, Map<number, CellRun[]>>();
  const blocksOf = (table: number): Map<number, CellRun[]> => {
    let blocks = byTable.get(table);
    if (blocks === undefined) byTable.set(table, (blocks = new Map()));
    return blocks;
  };
  for (const run of runs) {
    const blocks = blocksOf(run.table);
    const list = blocks.get(run.block);
    if (list === undefined) blocks.set(run.block, [run]);
    else list.push(run);
  }
  for (let t = 0; t < state.tables; t++) {
    for (let b = state.served; b < served; b++) {
      const blocks = blocksOf(t);
      if (!blocks.has(b)) blocks.set(b, []);
    }
  }
  const tables: TableWork[] = [...byTable.entries()]
    .sort(([a], [b]) => a - b)
    .map(([table, blocks]) => ({
      table,
      blocks: [...blocks.entries()].sort(([a], [b]) => a - b).map(([block, list]) => ({ block, runs: joinedRuns(list) })),
    }));
  return { kind: "fits", count, served, tables };
}
