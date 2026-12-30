/**
 * A sync module's record in its folder, `module.json`: the chain its files are of, the block they begin at, and the
 * height they were last published at, with that block's hash. Written after each publication, to a temporary file
 * renamed over it, so a crash leaves the old record or the new one.
 *
 * ```json
 * {"format":2,"module":"mod-dust","genesis":"…","first":3346139,"height":3605000,"hash":"…"}
 * ```
 *
 * Its format is that of everything the module writes in the folder, its public files' records among them: a build that
 * writes them otherwise writes another format.
 *
 * The folder is the module's own, but a module removes only what it owns in it ({@link ownedEntries}): its record, the
 * folders of the names it writes itself and each registered submodule's folder. At a start at
 * height c whose files begin at block f ({@link checkFolder}):
 *
 * - what it owns is emptied when its record is of another format (files a build of another format wrote, written
 *   again from the stored rows), of another genesis, begins at another block than f, names a height above c (a database restored from an earlier backup), or a hash that is not the stored block's at its height
 *   (another chain), or when the folder holds no record that can be read and nothing but what the module owns (a first
 *   start cut short);
 * - the start is refused, and nothing is removed, when the folder holds another module's record, or no record that
 *   can be read and anything the module does not own: an operator's data, or another program's.
 *
 * The public files' own records then decide how far each file is from c. (`mod-dust` opens a folder per ledger era,
 * so a new era never empties the folder of the one before: each era's folder is checked so, and the folder that holds
 * them holds nothing else, which its `folderOf` checks.)
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SyncModule } from "../manifest.js";

/** The record's file name in the module's folder. */
export const MODULE_RECORD = "module.json";

/** The temporary file the record is written to, then renamed over it. */
const RECORD_TEMPORARY = `${MODULE_RECORD}.tmp`;

/**
 * What a sync module owns in its folder: its record and the record's temporary file, the folders of the names it
 * writes itself (`own`, the date map's), and each registered submodule's folder, named by its id.
 */
export function ownedEntries(own: Iterable<string>, submodules: Iterable<string>): ReadonlySet<string> {
  return new Set([MODULE_RECORD, RECORD_TEMPORARY, ...own, ...submodules]);
}

/** The record's format, written in it: 2 since the public files' records name their content hash (`contentHash`). */
export const MODULE_RECORD_FORMAT = 2;

/** What the record holds. */
export interface ModuleRecord {
  readonly format: typeof MODULE_RECORD_FORMAT;
  readonly module: SyncModule;
  /** 64 lower-case hex digits. */
  readonly genesis: string;
  /** The block the files begin at: 0, or the first block of the ledger era (`mod-dust`). */
  readonly first: number;
  readonly height: number;
  /** The block's hash at `height`, 64 lower-case hex digits. */
  readonly hash: string;
}

const HEX = /^[0-9a-f]{64}$/;

/** The record in `folder`, or undefined when there is none or it cannot be read as one of this format. */
export async function readModuleRecord(folder: string): Promise<ModuleRecord | undefined> {
  const found = await findModuleRecord(folder);
  return found === undefined || "otherFormat" in found ? undefined : found;
}

/**
 * The record in `folder`; the module and format of a record of another format, which this build does not read; or
 * undefined when there is none or it cannot be read as either.
 */
async function findModuleRecord(folder: string): Promise<ModuleRecord | { readonly module: SyncModule; readonly otherFormat: number } | undefined> {
  let text: string;
  try {
    text = await readFile(join(folder, MODULE_RECORD), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    const module = value.module;
    if (module !== "mod-shielded" && module !== "mod-dust") return undefined;
    if (Number.isSafeInteger(value.format) && value.format !== MODULE_RECORD_FORMAT) return { module, otherFormat: value.format as number };
    const fine =
      value.format === MODULE_RECORD_FORMAT &&
      typeof value.genesis === "string" &&
      HEX.test(value.genesis) &&
      Number.isSafeInteger(value.first) &&
      (value.first as number) >= 0 &&
      Number.isSafeInteger(value.height) &&
      (value.height as number) >= (value.first as number) &&
      typeof value.hash === "string" &&
      HEX.test(value.hash);
    return fine ? (value as unknown as ModuleRecord) : undefined;
  } catch {
    return undefined;
  }
}

/** Writes the record, durably enough for a start to trust: a temporary file renamed over it. */
export async function writeModuleRecord(folder: string, record: Omit<ModuleRecord, "format">): Promise<void> {
  const full: ModuleRecord = {
    format: MODULE_RECORD_FORMAT,
    module: record.module,
    genesis: record.genesis,
    first: record.first,
    height: record.height,
    hash: record.hash,
  };
  await writeFile(join(folder, RECORD_TEMPORARY), JSON.stringify(full));
  await rename(join(folder, RECORD_TEMPORARY), join(folder, MODULE_RECORD));
}

/** Removes what the module owns in `folder` (`owned`, {@link ownedEntries}), and nothing else; the folder is kept. */
export async function emptyOwned(folder: string, owned: ReadonlySet<string>): Promise<void> {
  await mkdir(folder, { recursive: true });
  for (const name of await readdir(folder)) if (owned.has(name)) await rm(join(folder, name), { recursive: true, force: true });
}

/**
 * What a start finds in its folder: content it keeps (`keep`), what it owns to empty first (`empty`, with why), or a
 * folder it must not touch (`refuse`, with why).
 */
export type FolderCheck =
  | { readonly kind: "keep" }
  | { readonly kind: "empty"; readonly why: string }
  | { readonly kind: "refuse"; readonly why: string };

/** The most entries a refusal names. */
const NAMED = 5;

/**
 * Checks the module's folder at a start at `height` on the chain `genesis`, its files beginning at block `first` (see
 * the module comment). `owned` is what the module owns in it ({@link ownedEntries}); `hashAt` gives the stored block's
 * hash at a height at or below `height`. An absent or empty folder is kept.
 */
export async function checkFolder(
  folder: string,
  module: SyncModule,
  genesis: string,
  first: number,
  height: number,
  hashAt: (height: number) => Promise<string>,
  owned: ReadonlySet<string>,
): Promise<FolderCheck> {
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "keep" };
    throw error;
  }
  if (names.length === 0) return { kind: "keep" };
  const record = await findModuleRecord(folder);
  if (record === undefined) {
    const others = names.filter((name) => !owned.has(name)).sort();
    if (others.length === 0) return { kind: "empty", why: `the folder holds no record of ${module} that can be read` };
    const listed = others.slice(0, NAMED).join(", ") + (others.length > NAMED ? ` and ${others.length - NAMED} more` : "");
    return { kind: "refuse", why: `it holds no record of ${module} that can be read, and holds what ${module} does not own: ${listed}` };
  }
  if (record.module !== module) return { kind: "refuse", why: `it holds ${record.module}'s record: each sync module needs a folder of its own` };
  if ("otherFormat" in record) {
    return { kind: "empty", why: `the folder's files are of format ${record.otherFormat}, and this build writes format ${MODULE_RECORD_FORMAT}: they are written again from the stored rows` };
  }
  if (record.genesis !== genesis) return { kind: "empty", why: "the folder's files are of another genesis" };
  if (record.first !== first) return { kind: "empty", why: `the folder's files begin at block ${record.first}, not ${first}` };
  if (record.height > height) return { kind: "empty", why: `the folder's files were published at height ${record.height}, above the start at ${height}` };
  if ((await hashAt(record.height)) !== record.hash) return { kind: "empty", why: `the folder's files were published at height ${record.height} of another chain` };
  return { kind: "keep" };
}
