/**
 * Which names a sync module publishes at a height. A name is present when:
 * - every part it has (its file; its table, when it has one) is given by a submodule that registered and is running
 *   (its start succeeded and no block dropped it);
 * - every name it depends on is present: a group table the name its tree's size is in (`paths` needs `commitments`,
 *   `generation-paths` needs `first-coins`), and the date map both of its columns (`commitments` and `nullifiers`;
 *   `spends` and `first-coins`);
 * - the names it comes with are present ({@link TOGETHER}): `first-coins` and `first-coins-changes`.
 *
 * A present name whose table the follower stopped following keeps its file: it is present with its table not served.
 * An absent name is not in the manifest; its file, query and masks routes answer 404, and so do those of the files that
 * come with it ({@link SECOND_FILES}).
 */

import { manifestNames, type SyncModule, tableOfName } from "../manifest.js";
import type { NamePart } from "./registry.js";

/** The two columns of each sync module's date map: the names whose files it points into, in its pairs' order. */
export const DATE_MAP_COLUMNS: Readonly<Record<SyncModule, readonly [string, string]>> = Object.freeze({
  "mod-shielded": Object.freeze(["commitments", "nullifiers"] as const),
  "mod-dust": Object.freeze(["spends", "first-coins"] as const),
});

/** The date map's name. */
export const DATE_MAP_NAME = "date-map";

/**
 * Names published together or not at all: a wallet that holds one needs the others. `first-coins` is changed in place
 * (a first coin's spent time), and `first-coins-changes` is the log of those changes, which a returning wallet applies
 * to its copy: one without the other is absent.
 */
export const TOGETHER: Readonly<Record<SyncModule, readonly (readonly string[])[]>> = Object.freeze({
  "mod-shielded": Object.freeze([]),
  "mod-dust": Object.freeze([Object.freeze(["first-coins", "first-coins-changes"])]),
});

/** The names `name` is published with ({@link TOGETHER}), itself left out. */
export function togetherWith(module: SyncModule, name: string): readonly string[] {
  return TOGETHER[module].filter((group) => group.includes(name)).flatMap((group) => group.filter((other) => other !== name));
}

/**
 * Files served beside a name's own, with no entry in the manifest: per module, each such file and the name it comes
 * with. The submodule that gives the name's file gives them from the same start and writes them at the same heights;
 * they are served while the name is present (`GET /<area>/file/<file>`), their snapshots taken at the same
 * publication as the name's file, and a wallet checks their length against the name's entry. `spends-chunks` is the
 * Dust spend file's index: 8 bytes a chunk of `spends`.
 */
export const SECOND_FILES: Readonly<Record<SyncModule, Readonly<Record<string, string>>>> = Object.freeze({
  "mod-shielded": Object.freeze({}),
  "mod-dust": Object.freeze({ "spends-chunks": "spends" }),
});

/** The files served beside `name`'s own file ({@link SECOND_FILES}). */
export function secondFilesOf(module: SyncModule, name: string): readonly string[] {
  return Object.entries(SECOND_FILES[module])
    .filter(([, of]) => of === name)
    .map(([file]) => file);
}

/** The name a file of `module` belongs to: itself, or the name a second file comes with. */
export function nameOfFile(module: SyncModule, file: string): string {
  return SECOND_FILES[module][file] ?? file;
}

/** Whether a name is published, and whether its table is served. */
export interface NamePresence {
  readonly name: string;
  readonly present: boolean;
  /** Present with its table served; false for a name with no table. */
  readonly table: boolean;
  /** Why it is absent, or why its table is not served. */
  readonly reason?: string;
}

/** What the rules read of the sync module's state. */
export interface PresenceState {
  /** The submodule that registered `part` of `name`, if any. */
  holder(name: string, part: NamePart): string | undefined;
  /** Why the submodule `id` is not running (no start yet, a failed start, dropped at a block), or undefined when it runs. */
  notRunning(id: string): string | undefined;
  /** Why the table of `name` stopped, or undefined when it follows. */
  stopped(name: string): string | undefined;
}

/** Every name of `module`, in its order, with whether it is published (see the module comment). */
export function namePresence(module: SyncModule, state: PresenceState): NamePresence[] {
  const byName = new Map<string, NamePresence>();
  const absent = (name: string, reason: string): NamePresence => Object.freeze({ name, present: false, table: false, reason });
  // A name only ever depends on names before it in the module's order, but the rule does not rely on it.
  const of = (name: string): NamePresence => {
    const known = byName.get(name);
    if (known !== undefined) return known;
    const found = decide(name);
    byName.set(name, found);
    return found;
  };
  const decide = (name: string): NamePresence => {
    if (name === DATE_MAP_NAME) {
      const missing = DATE_MAP_COLUMNS[module].filter((column) => !of(column).present);
      return missing.length === 0 ? Object.freeze({ name, present: true, table: false }) : absent(name, `its column ${missing.join(" and ")} is absent`);
    }
    const description = manifestNames(module).find((d) => d.name === name)!;
    const hasTable = tableOfName(description) !== undefined;
    const own = partsMissing(name);
    if (own !== undefined) return absent(name, own);
    for (const other of togetherWith(module, name)) {
      const why = partsMissing(other);
      if (why !== undefined) return absent(name, `it comes with ${other}, which is absent: ${why}`);
    }
    const tree = description.tree?.name;
    if (tree !== undefined && tree !== name && !of(tree).present) return absent(name, `its tree's size is ${tree}'s, which is absent`);
    if (!hasTable) return Object.freeze({ name, present: true, table: false });
    const stopped = state.stopped(name);
    return stopped === undefined ? Object.freeze({ name, present: true, table: true }) : Object.freeze({ name, present: true, table: false, reason: `its table is not served: ${stopped}` });
  };
  /** Why a part of `name` is not given by a running submodule, or undefined when every part is. */
  const partsMissing = (name: string): string | undefined => {
    const description = manifestNames(module).find((d) => d.name === name)!;
    for (const part of tableOfName(description) !== undefined ? (["file", "table"] as const) : (["file"] as const)) {
      const holder = state.holder(name, part);
      if (holder === undefined) return `no submodule gives its ${part}`;
      const why = state.notRunning(holder);
      if (why !== undefined) return `${holder}, which gives its ${part}, is not running: ${why}`;
    }
    return undefined;
  };
  return manifestNames(module).map((d) => of(d.name));
}
