/**
 * An area: a part of the module API that consumers see, named apart from the modules that serve it. A route is served
 * at `/<area><path>` and known as `<area>.<name>`; a topic is known as `<area>.<name>`. Several modules may serve one
 * area, so a route can move between modules without its consumers noticing.
 *
 * The standard areas are in `../areas.ts`; a module that extends one imports it, and a module may define its own.
 * Areas are matched by name: one name given two different descriptions refuses startup (`conflicting-api-area`).
 */

/** An area's name: lowercase words joined by `-`, at most 63 characters. */
export const AREA_NAME = /^(?=.{1,63}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** An area (see the module comment). */
export interface Area {
  readonly name: string;
  /** What the area serves, in a sentence or two: the API's description shows it. */
  readonly description?: string;
}

/** {@link Area}, checked: throws a `TypeError` for a name that is not {@link AREA_NAME} or a description that is no string. */
export function defineArea(area: Area): Area {
  if (typeof area !== "object" || area === null) throw new TypeError("an area is { name, description? }");
  const { name, description } = area;
  if (typeof name !== "string" || !AREA_NAME.test(name)) {
    throw new TypeError(`an area's name is lowercase words joined by -, at most 63 characters: ${JSON.stringify(name)}`);
  }
  if (description !== undefined && typeof description !== "string") throw new TypeError(`the area ${name}'s description is not a string`);
  return Object.freeze({ name, ...(description === undefined ? {} : { description }) });
}

/** `area`'s name, if it is an area; `undefined` otherwise. */
export const areaNameOf = (area: unknown): string | undefined => {
  if (typeof area !== "object" || area === null) return undefined;
  const { name } = area as { name?: unknown };
  return typeof name === "string" && AREA_NAME.test(name) ? name : undefined;
};

/**
 * The areas of `areas` by name, each with the description one of them gives; the first name given two different
 * descriptions as `conflict`, with both.
 */
export function mergeAreas(areas: readonly Area[]): { readonly areas: ReadonlyMap<string, Area>; readonly conflict?: readonly [Area, Area] } {
  const merged = new Map<string, Area>();
  for (const area of areas) {
    const known = merged.get(area.name);
    if (known === undefined || (known.description === undefined && area.description !== undefined)) {
      merged.set(area.name, area);
      continue;
    }
    if (area.description !== undefined && area.description !== known.description) return { areas: merged, conflict: [known, area] };
  }
  return { areas: merged };
}
