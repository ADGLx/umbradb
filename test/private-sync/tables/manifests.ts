import { readFileSync } from "node:fs";

import {
  type Allocation,
  changesSince,
  type Manifest,
  type MaskPart,
  masksToDownload,
  type NameEntry,
  parseManifest,
  type Profile,
  shapeFor,
  type SyncModule,
  tablesFor,
  writeManifest,
} from "../../../src/private-sync/tables/index.js";

const VECTORS = new URL("../vectors/manifest/", import.meta.url);

/**
 * A layout of `records` records in at least `atLeast` tables: a wallet reads the tables a manifest gives, also when the
 * records would fit in fewer.
 */
export function tablesAtLeast(profile: Profile, recordBytes: number, records: number, atLeast: number): Allocation {
  const fewest = tablesFor(profile, recordBytes, records);
  if (fewest.tables >= atLeast) return fewest;
  return { tables: atLeast, ...shapeFor(profile, recordBytes, Math.ceil(records / atLeast))! };
}

/** A vector file of `test/private-sync/vectors/manifest/`, as text. */
export function vectorText(file: string): string {
  return readFileSync(new URL(file, VECTORS), "utf8");
}

/** A vector file of `test/private-sync/vectors/manifest/`, parsed as JSON. */
export function vectorJson(file: string): any {
  return JSON.parse(vectorText(file));
}

/** A vector manifest, parsed. */
export function vectorManifest(module: SyncModule, file: string): Manifest {
  return parseManifest(module, vectorText(file));
}

export const shieldedMainnet = (): Manifest => vectorManifest("mod-shielded", "shielded-mainnet.json");
export const dustMainnet = (): Manifest => vectorManifest("mod-dust", "dust-mainnet.json");
export const shielded50Million = (): Manifest => vectorManifest("mod-shielded", "shielded-50-million.json");

/** What to change in a manifest: top-level fields, and per name a patch, or `null` to remove the name. */
export interface Patch {
  readonly top?: Partial<Omit<Manifest, "names" | "module" | "profile">>;
  readonly names?: Readonly<Record<string, Partial<NameEntry> | null>>;
}

/** `manifest` with `patch` applied, checked by the parser (through the canonical writer), so it is a valid manifest. */
export function patched(manifest: Manifest, patch: Patch): Manifest {
  const names: Record<string, NameEntry> = { ...manifest.names };
  for (const [name, p] of Object.entries(patch.names ?? {})) {
    if (p === null) delete names[name];
    else names[name] = { ...names[name], ...p } as NameEntry;
  }
  const next: Manifest = { ...manifest, ...patch.top, names };
  return parseManifest(manifest.module, writeManifest(next));
}

/** A mask part as `name/table/block`. */
export const maskKey = (m: MaskPart): string => `${m.name}/${m.table}/${m.block}`;

/**
 * The masks a wallet holds, as `name/table/block`, after it applies `changesSince(copy, now)` to those it downloaded at
 * `copy`: a name rebuilt, new or restarted is read again from nothing, a dropped one is forgotten, an updated one keeps
 * its masks and replaces the listed ones.
 */
export function heldAfter(copy: Manifest, now: Manifest): Set<string> {
  const c = changesSince(copy, now);
  const held = new Map<string, Set<string>>();
  const of = (name: string): Set<string> => held.get(name) ?? held.set(name, new Set()).get(name)!;
  if (c.restart === undefined) for (const m of masksToDownload(copy)) of(m.name).add(maskKey(m));
  for (const name of c.dropped) held.delete(name);
  for (const n of c.names) {
    if (n.why !== "updated") held.set(n.name, new Set());
    for (const m of n.masks) of(n.name).add(maskKey(m));
  }
  return new Set([...held.values()].flatMap((s) => [...s]));
}
