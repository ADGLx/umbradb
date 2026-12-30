import { describe, expect, it } from "vitest";

import {
  capacityOf,
  changesSince,
  colsFor,
  GROUP_RECORD_BYTES,
  type Manifest,
  masksToDownload,
  maxColsFor,
  nullifierReadMasks,
  recordGeometry,
  tablesFor,
} from "../../../src/private-sync/tables/index.js";
import { dustMainnet, heldAfter, maskKey, patched, shieldedMainnet, tablesAtLeast } from "./manifests.js";
import { seeded } from "./random.js";

/**
 * A returning wallet holds the masks it downloaded at its copy's height and applies what `changesSince` lists: it must
 * end with exactly the masks a fresh wallet downloads at the new height (every block served, in every table, of a
 * name with records), and every block whose content changed must be among those it reads again. Checked over
 * generated pairs of manifests (fixed seed), with copies that end at the edges of units, groups and halves, for every
 * name a wallet keeps masks of, one to four tables, and rebuilds and splits. The nullifier table, whose masks a wallet
 * keeps none of, is generated too: no step lists its masks, its file is read from the count held, and a history read
 * at the new height takes every block served.
 */

const p = shieldedMainnet().profile;
const H = 3_605_000;
const key = maskKey;

/** A name's layout: N tables of `rows`, its records per unit (P), and the columns it serves in copy and now. */
interface Layout {
  readonly tables: number;
  readonly rows: number;
  readonly perUnit: number;
  readonly blocksPerRecord: number;
}

type Rng = ReturnType<typeof seeded>;

/** A layout for up to `most` records of `bytes` bytes, as a server's allocation: N at least the fewest, plus 0 to 2. */
function layoutFor(rng: Rng, bytes: number, most: number): Layout & { readonly capacity: number } {
  const fewest = tablesFor(p, bytes, most).tables;
  const a = tablesAtLeast(p, bytes, most, fewest + rng.int(0, 2));
  const g = recordGeometry(p, bytes);
  return { tables: a.tables, rows: a.rows, perUnit: a.rows * g.recordsPerRow, blocksPerRecord: g.blocksPerRecord, capacity: a.tables * capacityOf(p, g, a) };
}

/** Records in table k of `records`: ⌈(records − k) / N⌉. */
const inTable = (records: number, tables: number, k: number): number => Math.max(0, Math.ceil((records - k) / tables));

/** The columns a table of `records` records serves: those of table 0, at least one unit, with 0 to 1 unit to spare. */
function served(rng: Rng, l: Layout, bytes: number, records: number, spare: boolean): number {
  const g = recordGeometry(p, bytes);
  const unit = l.blocksPerRecord * p.ring;
  const cols = colsFor(p, g, l.rows, inTable(records, l.tables, 0)) + (spare ? rng.int(0, 1) * unit : 0);
  return Math.min(cols, Math.floor(Math.min(maxColsFor(p, g), p.maxCells / l.rows) / unit) * unit);
}

/**
 * The blocks a wallet downloads of a name of `records` records whose tables serve `cols` columns: every block served,
 * [0, `cols` / ring) in every table, the fullest table's blocks; none when it has no record.
 */
function blocksServed(name: string, l: Layout, records: number, cols: number): Set<string> {
  const out = new Set<string>();
  for (let k = 0; records > 0 && k < l.tables; k++) {
    for (let b = 0; b < cols / p.ring; b++) out.add(`${name}/${k}/${b}`);
  }
  return out;
}

/** Blocks of `name` whose records changed when keys [r0, r1) were appended, per table (records one block wide). */
function blocksOfNewRecords(name: string, l: Layout, r0: number, r1: number): Set<string> {
  const out = new Set<string>();
  for (let k = 0; k < l.tables; k++) {
    const l0 = inTable(r0, l.tables, k);
    const l1 = inTable(r1, l.tables, k);
    for (let u = Math.floor(l0 / l.perUnit); l1 > l0 && u <= Math.floor((l1 - 1) / l.perUnit); u++) out.add(`${name}/${k}/${u}`);
  }
  return out;
}

/** Blocks of a group table whose cells changed when leaves [t0, t1) were added: per group, the halves they fall in. */
function blocksOfNewLeaves(name: string, l: Layout, t0: number, t1: number): Set<string> {
  const out = new Set<string>();
  for (let g = Math.floor(t0 / 256); g < Math.ceil(t1 / 256); g++) {
    const from = Math.max(t0, g * 256);
    const to = Math.min(t1, (g + 1) * 256);
    const unit = Math.floor(Math.floor(g / l.tables) / l.perUnit);
    for (const h of [0, 1]) if (from < g * 256 + (h + 1) * 128 && to > g * 256 + h * 128) out.add(`${name}/${g % l.tables}/${unit * 2 + h}`);
  }
  return out;
}

/**
 * A count of records (or leaves) up to `most`, at an edge of the layout as often as not: 0, a unit filled in every
 * table or in table k, a group's or a half's edge, or anywhere. `scale` is 256 for a group table counted in leaves.
 */
function edgeCount(rng: Rng, l: Layout, most: number, scale: number): number {
  const units = Math.max(1, Math.floor(most / scale / (l.perUnit * l.tables)));
  const pick = rng.int(0, 5);
  let n: number;
  if (pick === 0) n = 0;
  else if (pick <= 2) n = (rng.int(0, units) * l.perUnit * l.tables + rng.int(0, l.tables - 1)) * scale + rng.int(-1, 1);
  else if (pick === 3 && scale === 256) n = rng.int(0, Math.floor(most / 256)) * 256 + [0, 1, 127, 128, 129, 255][rng.int(0, 5)]!;
  else n = rng.int(0, most);
  return Math.min(most, Math.max(0, n));
}

/** A growth from a count: none, within a half, across a group, across units, or a lot. */
function growth(rng: Rng, l: Layout, scale: number): number {
  return [0, rng.int(1, 128), rng.int(1, 600), rng.int(1, 3 * l.perUnit * scale), rng.int(1, 40 * l.perUnit * scale)][rng.int(0, 4)]!;
}

/** What a generated pair expects: per name, the blocks whose content changed, and whether it was rebuilt. */
interface Pair {
  readonly copy: Manifest;
  readonly now: Manifest;
  readonly changedContent: ReadonlyMap<string, ReadonlySet<string>>;
  /** Per name, the blocks a wallet downloads in the copy and now, by the layouts and columns (independent of the library). */
  readonly holding: ReadonlyMap<string, readonly [ReadonlySet<string>, ReadonlySet<string>]>;
  readonly rebuilt: ReadonlySet<string>;
  /** The nullifier name of a shielded pair: its layouts and its entries in the copy and now. */
  readonly nullifiers?: { readonly before: Layout; readonly after: Layout; readonly n0: number; readonly n1: number; readonly cols: readonly [number, number] };
}

/** Now's layout: the copy's, or with probability 1/8 rebuilt with more rows or split into more tables. */
function laterLayout(rng: Rng, bytes: number, l: Layout & { capacity: number }, most: number): Layout & { capacity: number } {
  if (rng.int(0, 7) !== 0) return l;
  const g = recordGeometry(p, bytes);
  const a = tablesAtLeast(p, bytes, most + rng.int(1, l.capacity), l.tables + rng.int(0, 1));
  return { tables: a.tables, rows: a.rows, perUnit: a.rows * g.recordsPerRow, blocksPerRecord: g.blocksPerRecord, capacity: a.tables * capacityOf(p, g, a) };
}

const same = (a: Layout, b: Layout): boolean => a.tables === b.tables && a.rows === b.rows;

/** Now's columns: a server never serves fewer blocks than before on a layout it keeps, at least the copy's then. */
const wider = (l0: Layout, l1: Layout, before: number, now: number): number => (same(l0, l1) ? Math.max(before, now) : now);

/** Per table, the blocks of the units that hold records of `records`: units [0, ⌈records in table k / P⌉). */
function blocksWithRecords(name: string, l: Layout, records: number): Set<string> {
  const out = new Set<string>();
  for (let k = 0; k < l.tables; k++) {
    const units = Math.ceil(inTable(records, l.tables, k) / l.perUnit);
    for (let b = 0; b < units * l.blocksPerRecord; b++) out.add(`${name}/${k}/${b}`);
  }
  return out;
}

/**
 * A shielded pair. The nullifier name's counts and layouts come from `nullifierRng`, so the other names' pairs are
 * those `rng` alone gives.
 */
function shieldedPair(rng: Rng, nullifierRng: Rng): Pair {
  const magnitude = Math.floor(10 ** (rng.next() * 7.3));
  const c = layoutFor(rng, 98, magnitude);
  const g = layoutFor(rng, GROUP_RECORD_BYTES, Math.ceil(magnitude / 256) + 1);
  const most = Math.min(c.capacity, g.capacity * 256);
  // The tree's size at an edge of either table.
  const t0 = rng.int(0, 1) === 0 ? edgeCount(rng, c, most, 1) : edgeCount(rng, g, most, 256);
  const t1 = Math.min(most, t0 + growth(rng, rng.int(0, 1) === 0 ? c : g, rng.int(0, 1) === 0 ? 1 : 256));
  const c1 = laterLayout(rng, 98, c, t1);
  const g1 = laterLayout(rng, GROUP_RECORD_BYTES, g, Math.ceil(t1 / 256));
  const names = (cl: Layout, gl: Layout, t: number, cols: readonly [number, number]) => ({
    commitments: { entries: t, tables: cl.tables, rows: cl.rows, cols: cols[0] },
    paths: { tables: gl.tables, rows: gl.rows, cols: cols[1] },
  });
  // The nullifier table: up to about 160 million records of 33 bytes, so up to two splits from its first layout.
  const nl = layoutFor(nullifierRng, 33, Math.floor(10 ** (nullifierRng.next() * 8.2)));
  const n0 = edgeCount(nullifierRng, nl, nl.capacity, 1);
  const n1 = Math.min(nl.capacity, n0 + growth(nullifierRng, nl, 1));
  const nl1 = laterLayout(nullifierRng, 33, nl, n1);
  const cols0 = [served(rng, c, 98, t0, true), served(rng, g, GROUP_RECORD_BYTES, Math.ceil(t0 / 256), true)] as const;
  const cols1 = [
    wider(c, c1, cols0[0], served(rng, c1, 98, t1, false)),
    wider(g, g1, cols0[1], served(rng, g1, GROUP_RECORD_BYTES, Math.ceil(t1 / 256), false)),
  ] as const;
  const nCols0 = served(nullifierRng, nl, 33, n0, true);
  const nCols1 = wider(nl, nl1, nCols0, served(nullifierRng, nl1, 33, n1, false));
  const nullifiers = (l: Layout, n: number, cols: number) => ({ entries: n, tables: l.tables, rows: l.rows, cols });
  const copy = patched(shieldedMainnet(), { names: { ...names(c, g, t0, cols0), nullifiers: nullifiers(nl, n0, nCols0) } });
  const now = patched(shieldedMainnet(), { top: { height: H + rng.int(1, 40) }, names: { ...names(c1, g1, t1, cols1), nullifiers: nullifiers(nl1, n1, nCols1) } });
  return {
    copy,
    now,
    nullifiers: { before: nl, after: nl1, n0, n1, cols: [nCols0, nCols1] },
    changedContent: new Map([
      ["commitments", blocksOfNewRecords("commitments", c1, t0, t1)],
      ["paths", blocksOfNewLeaves("paths", g1, t0, t1)],
    ]),
    holding: new Map([
      ["commitments", [blocksServed("commitments", c, t0, cols0[0]), blocksServed("commitments", c1, t1, cols1[0])]],
      ["paths", [blocksServed("paths", g, Math.ceil(t0 / 256), cols0[1]), blocksServed("paths", g1, Math.ceil(t1 / 256), cols1[1])]],
    ]),
    rebuilt: new Set([...(same(c, c1) ? [] : ["commitments"]), ...(same(g, g1) ? [] : ["paths"])]),
  };
}

/** `changed` of a table at `height`: per table, per served block, from `pick(table, block)`. */
function changedList(l: Layout, cols: number, pick: (k: number, b: number) => number): number[][] {
  return Array.from({ length: l.tables }, (_, k) => Array.from({ length: cols / p.ring }, (__, b) => pick(k, b)));
}

function dustPair(rng: Rng): Pair {
  const magnitude = Math.floor(10 ** (rng.next() * 6.5));
  const height = H + rng.int(1, 40);
  // The Dust commitment tree, a group table counted in leaves.
  const d = layoutFor(rng, GROUP_RECORD_BYTES, Math.ceil(magnitude / 256) + 1);
  const d0 = edgeCount(rng, d, d.capacity * 256, 256);
  const d1 = Math.min(d.capacity * 256, d0 + growth(rng, d, 256));
  const dl = laterLayout(rng, GROUP_RECORD_BYTES, d, Math.ceil(d1 / 256));
  // First coins, whose count is the generation tree's size.
  const f = layoutFor(rng, 64, magnitude);
  const gp = layoutFor(rng, GROUP_RECORD_BYTES, Math.ceil(magnitude / 256) + 1);
  const most = Math.min(f.capacity, gp.capacity * 256);
  const f0 = rng.int(0, 1) === 0 ? edgeCount(rng, f, most, 1) : edgeCount(rng, gp, most, 256);
  const f1 = Math.min(most, f0 + growth(rng, rng.int(0, 1) === 0 ? f : gp, rng.int(0, 1) === 0 ? 1 : 256));
  const fl = laterLayout(rng, 64, f, f1);
  const gl = laterLayout(rng, GROUP_RECORD_BYTES, gp, Math.ceil(f1 / 256));

  const fCols0 = served(rng, f, 64, f0, true);
  const fCols = [fCols0, wider(f, fl, fCols0, served(rng, fl, 64, f1, false))] as const;
  const gCols0 = served(rng, gp, GROUP_RECORD_BYTES, Math.ceil(f0 / 256), true);
  const gCols = [gCols0, wider(gp, gl, gCols0, served(rng, gl, GROUP_RECORD_BYTES, Math.ceil(f1 / 256), false))] as const;
  // The copy's heights, at or below its height; now's: a block whose records were appended to, or changed in place,
  // gets a height after the copy's. A block served now that no record has written (a new unit's second half, a table
  // behind table 0) gets the height it was first served, or 0, which a server may write for a block never written.
  const copyHeight = (_k: number, _b: number) => rng.int(H - 500, H);
  const fCopy = changedList(f, fCols[0], copyHeight);
  const gCopy = changedList(gp, gCols[0], copyHeight);
  const appendedF = blocksOfNewRecords("first-coins", fl, f0, f1);
  const appendedG = blocksOfNewLeaves("generation-paths", gl, f0, f1);
  const holdingF = blocksWithRecords("first-coins", f, f0);
  const holdingG = blocksWithRecords("generation-paths", gp, Math.ceil(f0 / 256));
  const later = (name: string, appended: Set<string>, holding: Set<string>, before: number[][], l: Layout, l0: Layout) => (k: number, b: number) => {
    const at = `${name}/${k}/${b}`;
    if (!same(l, l0)) return height;
    if (appended.has(at) || (holding.has(at) && rng.int(0, 4) === 0)) return rng.int(H + 1, height);
    if (holding.has(at)) return before[k]![b] ?? rng.int(H - 500, H);
    return rng.int(0, 1) === 0 ? 0 : height;
  };
  const fNow = changedList(fl, fCols[1], later("first-coins", appendedF, holdingF, fCopy, fl, f));
  const gNow = changedList(gl, gCols[1], later("generation-paths", appendedG, holdingG, gCopy, gl, gp));
  const names = (l: Layout, cols: number, extra: object) => ({ tables: l.tables, rows: l.rows, cols, ...extra });
  const dCols0 = served(rng, d, GROUP_RECORD_BYTES, Math.ceil(d0 / 256), true);
  const dCols1 = wider(d, dl, dCols0, served(rng, dl, GROUP_RECORD_BYTES, Math.ceil(d1 / 256), false));
  const copy = patched(dustMainnet(), {
    names: {
      paths: names(d, dCols0, { leaves: d0 }),
      "first-coins": names(f, fCols[0], { entries: f0, changed: fCopy }),
      "generation-paths": names(gp, gCols[0], { changed: gCopy }),
    },
  });
  const now = patched(dustMainnet(), {
    top: { height },
    names: {
      paths: names(dl, dCols1, { leaves: d1 }),
      "first-coins": names(fl, fCols[1], { entries: f1, changed: fNow }),
      "generation-paths": names(gl, gCols[1], { changed: gNow }),
    },
  });
  const changedAbove = (name: string, list: number[][]) => new Set(list.flatMap((bs, k) => bs.flatMap((h, b) => (h > H ? [`${name}/${k}/${b}`] : []))));
  return {
    copy,
    now,
    changedContent: new Map([
      ["paths", blocksOfNewLeaves("paths", dl, d0, d1)],
      ["first-coins", changedAbove("first-coins", fNow)],
      ["generation-paths", changedAbove("generation-paths", gNow)],
    ]),
    holding: new Map([
      ["paths", [blocksServed("paths", d, Math.ceil(d0 / 256), dCols0), blocksServed("paths", dl, Math.ceil(d1 / 256), dCols1)]],
      ["first-coins", [blocksServed("first-coins", f, f0, fCols[0]), blocksServed("first-coins", fl, f1, fCols[1])]],
      ["generation-paths", [blocksServed("generation-paths", gp, Math.ceil(f0 / 256), gCols[0]), blocksServed("generation-paths", gl, Math.ceil(f1 / 256), gCols[1])]],
    ]),
    rebuilt: new Set([...(same(d, dl) ? [] : ["paths"]), ...(same(f, fl) ? [] : ["first-coins"]), ...(same(gp, gl) ? [] : ["generation-paths"])]),
  };
}

describe("a returning wallet against a fresh one, over generated pairs of manifests (fixed seed)", () => {
  it("ends with exactly the masks a fresh wallet downloads, and reads again every block whose content changed", () => {
    const rng = seeded(0x2e7e);
    const nullifierRng = seeded(0x2e7f);
    const seen = { pairs: 0, unitsOpened: 0, rebuilt: 0, halfOnly: 0, nullifiersRebuilt: 0, nullifierUnitsOpened: 0 };
    for (let i = 0; i < 600; i++) {
      const pair = i % 2 === 0 ? shieldedPair(rng, nullifierRng) : dustPair(rng);
      const { copy, now } = pair;
      const what = `pair ${i}: ${JSON.stringify(copy.names)} → ${JSON.stringify(now.names)}`;
      // The fresh wallet's masks are every block served, in every table, as the layouts and columns give them.
      const fresh = new Set(masksToDownload(now).map(key));
      expect(fresh, what).toEqual(new Set([...pair.holding.values()].flatMap(([, n]) => [...n])));
      expect(heldAfter(copy, now), what).toEqual(fresh);
      for (const n of changesSince(copy, now).names) {
        const listed = new Set(n.masks.map(key));
        const [before, after] = pair.holding.get(n.name) ?? [new Set<string>(), new Set<string>()];
        if (pair.rebuilt.has(n.name)) {
          expect(n.why, what).toBe("rebuilt");
          seen.rebuilt++;
          continue;
        }
        // An updated name: exactly the blocks served whose content changed, and the blocks new to the wallet.
        const opened = [...after].filter((b) => !before.has(b));
        const changed = [...(pair.changedContent.get(n.name) ?? [])].filter((b) => after.has(b));
        expect(listed, `${n.name} of ${what}`).toEqual(new Set([...changed, ...opened]));
        if (opened.some((b) => !changed.includes(b))) seen.unitsOpened++;
        if (n.name.endsWith("paths") && changed.length === 1) seen.halfOnly++;
      }
      if (pair.nullifiers !== undefined) {
        const { before, after, n0, n1, cols } = pair.nullifiers;
        const n = changesSince(copy, now).names.find((x) => x.name === "nullifiers");
        // No mask of the nullifier table at any step, whatever changed in it; its file from the count held, 7 bytes an entry.
        expect(n?.masks ?? [], what).toEqual([]);
        const file = n1 > n0 ? { kind: "entries", entries: [[n0, n1]], bytes: [[7 * n0, 7 * n1]], ifMatch: now.names.nullifiers!.etag } : undefined;
        expect(n?.file, what).toEqual(file);
        // A history read at the new height: every block served, in every table, as the layout gives them.
        const held = blocksServed("nullifiers", after, n1, cols[1]);
        expect(new Set(nullifierReadMasks(now).map(key)), what).toEqual(held);
        if (!same(before, after)) seen.nullifiersRebuilt++;
        else if ([...held].some((b) => !blocksServed("nullifiers", before, n0, cols[0]).has(b))) seen.nullifierUnitsOpened++;
      }
      seen.pairs++;
    }
    // The generator reaches the cases that matter: units opened with a half no leaf wrote, rebuilds and splits, and a
    // group read again in one half only.
    expect(seen.unitsOpened).toBeGreaterThan(30);
    expect(seen.rebuilt).toBeGreaterThan(30);
    expect(seen.halfOnly).toBeGreaterThan(30);
    expect(seen.nullifiersRebuilt).toBeGreaterThan(10);
    expect(seen.nullifierUnitsOpened).toBeGreaterThan(20);
  });
});
