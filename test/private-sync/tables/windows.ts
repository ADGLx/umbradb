import { DUST_AREA, SHIELDED_AREA } from "../../../src/modules/areas.js";
import type { Area } from "../../../src/modules/area.js";
import { type Manifest, servedState, type ServedState, type SyncModule } from "../../../src/private-sync/tables/index.js";
import { patched } from "./manifests.js";

/** The manifests of heights [from, to], each `manifest` at that height (a `changed` height kept at most it). */
export function windowOf(manifest: Manifest, from: number, to: number): Manifest[] {
  return Array.from({ length: to - from + 1 }, (_, i) => {
    const height = from + i;
    const names = Object.fromEntries(
      Object.entries(manifest.names)
        .filter(([, entry]) => entry.changed !== undefined)
        .map(([name, entry]) => [name, { changed: entry.changed!.map((heights) => heights.map((h) => Math.min(h, height))) }]),
    );
    return patched(manifest, { top: { height, oldestHeight: from }, names });
  });
}

/** The area a sync module serves its routes in, as the real modules do. */
export const areaOf = (module: SyncModule): Area => (module === "mod-dust" ? DUST_AREA : SHIELDED_AREA);

/** The state of `module` serving `manifests`, its routes under its area. */
export const stateOf = (module: SyncModule, genesis: string, manifests: readonly Manifest[], eraFirstHeight?: number): ServedState =>
  servedState({ module, genesis, prefix: `/${areaOf(module).name}`, manifests, ...(eraFirstHeight === undefined ? {} : { eraFirstHeight }) });
