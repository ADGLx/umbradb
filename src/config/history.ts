/**
 * The configuration history. `core_chain.config` holds, per revision, its id, start, stop, version and data fields, so
 * that a configuration change affects only the future. This module is its pure part: what a revision records, how the
 * configuration is compared with the recorded rows, the version check, and what startup passes on. The table, its
 * reading and its writing belong to `core-chain` (`src/backbone/core-chain/history.ts`).
 *
 * **A revision's row** ({@link rowOf}) is keyed by `(id, start)` and holds:
 * - `stop`, as written; null when absent, and always null for `core`, whose stop is operational;
 * - `version`: a module's semver, or the core version's canonical JSON ({@link canonicalJson}: RFC 8785 on plain
 *   data, with keys sorted by UTF-16 code units and no whitespace);
 * - `data`, the revision's data fields. For a revision of the build's version these are its parsed settings of kind
 *   `data`, defaults applied. For an earlier `versionEntry` it is its `config` as written, which must equal the
 *   recorded data;
 * - `data_hash`: SHA-256 of the data's canonical encoding ({@link dataHash}), independent of property order.
 *
 * A scheduled revision (a `versionEntry` above the cursor) records only id, start, stop and version: `data` and
 * `data_hash` are null.
 *
 * **Effective stops.** A later revision of one id supersedes the earlier one from its start. So each revision's last
 * height is the next one's start − 1, or its own stop when that is lower. That leaves a gap: the module stops, and
 * starts again at the next revision, which the requirement graph then checks. An own stop at or above the next start
 * is superseded. The core's own stop is operational and bounds no revision.
 *
 * **The checks** ({@link HISTORY_RULES}) are run by {@link checkHistory} on the validated configuration, the cursor
 * (null on a new database), the build's declarations and the recorded rows. Each finds every violation of its kind,
 * and the first code with findings stops startup with all of them:
 * 1. `missing-entry`: the configuration lists, by `(id, start)`, every recorded row that starts at or below the
 *    cursor. A row that starts above it (any row, on a new database) has affected no stored data. It may be omitted,
 *    or moved (which omits its `(id, start)` and lists another), and is then deleted ({@link omissionAllowed},
 *    {@link HistoryCheck.deletes}).
 * 2. `changes-past`: an entry starting at or below the cursor c is recorded, with its version and every data field as
 *    recorded. For a module, its stop is also as recorded, unless the recorded stop is above c and the new one at or
 *    above it (no stop counts as above every c: {@link stopChangeAllowed}). Operational and secret fields are never recorded, so
 *    they may change at any restart, the core's stop among them.
 * 3. `upgrade-required`: for every entry, the revision covering c + 1 (S on a new database) names the build's version
 *    (`buildCoreVersion()` for `core`, the declaration's `version` for a module).
 * 4. `development-opt-in-required`: a `core` revision with `sweep: "off"` that runs above the cursor needs the
 *    development opt-in, which the process takes from its `core` revision ({@link HistoryInput.process}). This is the
 *    configuration's half of the opt-in check: PGlite's half is in `openPglite` (`./database.ts`), and a
 *    development-only module's in the requirement graph.
 *
 * Every check runs before any migration. The runner calls {@link checkHistory} after opening the database and reading
 * the cursor and the history, and before `resolveGraph` and `startDatabase`, so no `on-start-db` callback runs and no
 * `core_chain.migrations` row is added.
 *
 * `core-chain`'s `on-start-db` then runs the check again on the rows its own transaction reads. In that same
 * transaction it deletes its {@link HistoryCheck.deletes} and records its {@link HistoryCheck.writes}: the omitted rows
 * above the cursor; every entry above the cursor that differs from its row or has none; and a module's stop changed
 * above the cursor. Messages name paths, entries, fields, versions and heights, never a setting's value.
 */

import { createHash } from "node:crypto";
import { UmbraError } from "../db/errors.js";
import { encodeCanonical } from "../determinism/cbor.js";
import type { ModuleDeclaration } from "../modules/declaration.js";
import { type EntryRange, type GraphInput, utf8Order } from "../modules/graph.js";
import type { DeclarationSet } from "../modules/validation.js";
import { buildCoreVersion, type CoreVersion } from "./build.js";
import { CORE_ENTRY_ID } from "./entries.js";
import { pathOf, type PlainData, type PlainObject, samePlainData } from "./plain-data.js";
import {
  type CheckedConfig,
  type CheckedEntry,
  type EntryRef,
  entriesAtCursor,
  type Finding,
  type PlacedEntry,
} from "./validate.js";

/** A row of `core_chain.config`. */
export interface HistoryRow {
  readonly id: string;
  readonly start: bigint;
  /** The stop as written; null when absent, and always for `core`. */
  readonly stop: bigint | null;
  /** A module's semver, or the core version's canonical JSON. */
  readonly version: string;
  /** The data fields; null for a scheduled revision. */
  readonly data: PlainObject | null;
  /** SHA-256 of the data fields' canonical encoding; null with `data`. */
  readonly dataHash: Uint8Array | null;
}

/** The codes the history refuses with, in the order its checks run. */
export type HistoryCode = "missing-entry" | "changes-past" | "upgrade-required" | "development-opt-in-required";

const CODES: readonly HistoryCode[] = [
  "missing-entry",
  "changes-past",
  "upgrade-required",
  "development-opt-in-required",
];

/** One violation, as a configuration finding names it (`./validate.ts`), with its code and its facts. */
export interface HistoryFinding extends Finding {
  readonly code: HistoryCode;
  /** What the finding is about, as data: versions, stops, the entry a recorded row is — never a setting's value. */
  readonly about: Readonly<Record<string, unknown>>;
}

/** What the history's checks take. */
export interface HistoryInput {
  /** The validated configuration (`validateConfig`). */
  readonly config: CheckedConfig;
  /** The database's last committed height, or null on a new database, which has committed nothing. */
  readonly cursor: bigint | null;
  /** The build's validated declarations (`validateDeclarations`): the versions the build carries. */
  readonly declarations: DeclarationSet<ModuleDeclaration>;
  /** The rows of `core_chain.config` (`readHistory`); none on a new database. */
  readonly history: readonly HistoryRow[];
  /**
   * The process's `core` revision, whose operational settings it runs with (the resolver's `core`,
   * `src/runner/resolve.ts`): its development opt-in is the history's.
   */
  readonly process: CheckedEntry;
}

/** What the rules check (see {@link HistoryRule}). */
export interface HistoryContext {
  readonly file: string | null;
  readonly cursor: bigint | null;
  /** The configuration's revisions, placed against the cursor (`entriesAtCursor`). */
  readonly entries: readonly PlacedEntry[];
  readonly history: readonly HistoryRow[];
  /** The first height this process would run: cursor + 1, or S on a new database. */
  readonly next: bigint;
  /** The development opt-in of the process's `core` revision. */
  readonly developmentOptIn: boolean;
  /** The recorded row of `entry`'s `(id, start)`. */
  recorded(entry: CheckedEntry): HistoryRow | undefined;
  /** Whether the configuration lists `row`'s `(id, start)`. */
  listed(row: HistoryRow): boolean;
  /** The version this build carries for `id`: the core version for `core`, the declaration's for a module. */
  build(id: string): string | CoreVersion | undefined;
  /** `entry`'s effective last height, null for none. */
  last(entry: CheckedEntry): bigint | null;
  /** What `entry` records as its data fields ({@link recordedData}). */
  recordedData(entry: CheckedEntry): PlainObject | null;
  /** When a module's stop may change ({@link stopChangeAllowed}). */
  stopChangeAllowed(recorded: bigint | null, configured: bigint | null, cursor: bigint): boolean;
  /** When a recorded row may be omitted ({@link omissionAllowed}). */
  omissionAllowed(row: HistoryRow, cursor: bigint | null): boolean;
}

/** One check of the history: its findings, in entry order. */
export interface HistoryRule {
  readonly name: string;
  readonly code: HistoryCode;
  check(context: HistoryContext): readonly HistoryFinding[];
}

/**
 * What {@link checkHistory} may be given besides its input: the rules, what a revision records as data, when a stop may
 * change and when a row may be omitted. Each is replaceable, so that the negative controls can show what each one
 * decides.
 */
export interface HistoryOptions {
  /** The rules to run; {@link HISTORY_RULES} unless given. */
  readonly rules?: readonly HistoryRule[];
  /** What a revision records as its data fields; {@link recordedData} unless given. */
  readonly recordedData?: (entry: CheckedEntry) => PlainObject | null;
  /** When a module's changed stop is accepted; {@link stopChangeAllowed} unless given. */
  readonly stopChangeAllowed?: (recorded: bigint | null, configured: bigint | null, cursor: bigint) => boolean;
  /** When a recorded row the configuration omits is deleted instead of refused; {@link omissionAllowed} unless given. */
  readonly omissionAllowed?: (row: HistoryRow, cursor: bigint | null) => boolean;
}

/** What startup goes on with once the history accepted the configuration. */
export interface HistoryCheck {
  /** S. */
  readonly start: bigint;
  readonly cursor: bigint | null;
  /** The configuration's revisions, placed against the cursor. */
  readonly entries: readonly PlacedEntry[];
  /** The `core` revision whose operational settings the process uses. */
  readonly process: CheckedEntry;
  /** Its `developmentOptIn`. */
  readonly developmentOptIn: boolean;
  /** Every run module's revisions with their effective stops: `resolveGraph`'s `entries` ({@link graphInputOf}). */
  readonly graphEntries: readonly EntryRange[];
  /** For `startDatabase`: per module, the versions of its recorded revisions that cover S..cursor. */
  readonly committedVersions: ReadonlyMap<string, readonly string[]>;
  /** The rows `core-chain` records, each inserted or replacing the row of its `(id, start)`. */
  readonly writes: readonly HistoryRow[];
  /**
   * The recorded rows `core-chain` deletes, in the transaction that records the writes: those the configuration omits
   * that start above the cursor, as read. None of them has a `(id, start)` among the writes.
   */
  readonly deletes: readonly HistoryRow[];
}

/** The canonical JSON of plain data (RFC 8785 for this subset): keys sorted by UTF-16 code units, no whitespace. */
export function canonicalJson(value: PlainData): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((element) => canonicalJson(element)).join(",")}]`;
  const object = value as PlainObject;
  const members = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key] as PlainData)}`);
  return `{${members.join(",")}}`;
}

/** `data_hash`: SHA-256 of the canonical encoding of a revision's data fields. */
export function dataHash(data: PlainObject): Uint8Array {
  return new Uint8Array(createHash("sha256").update(encodeCanonical(data)).digest());
}

/** A revision's version as `core_chain.config.version` holds it: a module's semver, or the core version's JSON. */
export function versionText(version: string | CoreVersion): string {
  return typeof version === "string" ? version : canonicalJson(version);
}

/**
 * What a revision records as its data fields. For the build's version: its settings of kind `data`, every default
 * applied. Otherwise its `config` as written (an earlier revision's recorded data), or null for a scheduled one.
 */
export function recordedData(entry: CheckedEntry): PlainObject | null {
  return entry.buildVersion ? entry.data : entry.settings;
}

/** The stop a revision has of its own: a module's as written, none for `core` (its stop is operational). */
const ownStop = (entry: CheckedEntry): bigint | null =>
  entry.id === CORE_ENTRY_ID || entry.stop === null ? null : BigInt(entry.stop);

/** The row of `core_chain.config` that `entry` records. */
export function rowOf(
  entry: CheckedEntry,
  dataOf: (entry: CheckedEntry) => PlainObject | null = recordedData,
): HistoryRow {
  const data = dataOf(entry);
  return Object.freeze({
    id: entry.id,
    start: BigInt(entry.start),
    stop: ownStop(entry),
    version: versionText(entry.version),
    data,
    dataHash: data === null ? null : dataHash(data),
  });
}

/** A revision's id and heights. */
interface Span {
  readonly id: string;
  readonly start: bigint;
  readonly stop: bigint | null;
}

const lower = (a: bigint | null, b: bigint | null): bigint | null => (a === null ? b : b === null || a < b ? a : b);

/**
 * Each item's last height: its own stop, or the next start − 1 of its id when that is lower (see **Effective stops**
 * in the module comment). Items are revisions of any shape: `span` gives each one's id, start and own stop.
 */
export function lastHeights<T>(items: readonly T[], span: (item: T) => Span): Map<T, bigint | null> {
  const byId = new Map<string, { readonly item: T; readonly span: Span }[]>();
  for (const item of items) {
    const of = span(item);
    byId.set(of.id, [...(byId.get(of.id) ?? []), { item, span: of }]);
  }
  const last = new Map<T, bigint | null>();
  for (const list of byId.values()) {
    list.sort((a, b) => (a.span.start < b.span.start ? -1 : 1));
    list.forEach(({ item, span: of }, index) => {
      const next = list[index + 1];
      last.set(item, lower(of.stop, next === undefined ? null : next.span.start - 1n));
    });
  }
  return last;
}

const spanOf = (entry: CheckedEntry): Span => ({ id: entry.id, start: BigInt(entry.start), stop: ownStop(entry) });

/** The revisions of the modules the configuration runs: not the core's, and not a skipped module's. */
export function runEntries<E extends CheckedEntry>(entries: readonly E[]): readonly E[] {
  return entries.filter((entry) => entry.id !== CORE_ENTRY_ID && entry.skipped !== true);
}

/**
 * `resolveGraph`'s `entries`: every module revision ({@link runEntries}) with its effective stop, in the
 * configuration's order. A scheduled revision is among them, judged by this build's declaration, the only one it has.
 * The build stops before that revision starts, and the build carrying its version checks it again.
 */
export function graphEntries(entries: readonly CheckedEntry[]): EntryRange[] {
  const last = lastHeights(entries, spanOf);
  return runEntries(entries).map((entry) =>
    Object.freeze({ id: entry.id, start: BigInt(entry.start), stop: last.get(entry) ?? null }),
  );
}

const covers = (start: bigint, last: bigint | null, height: bigint): boolean =>
  start <= height && (last === null || height <= last);

/** The revision of `id` covering `height` (a later revision supersedes from its start), or undefined. */
export function revisionAt<E extends CheckedEntry>(entries: readonly E[], id: string, height: bigint): E | undefined {
  const own = entries.filter((entry) => entry.id === id);
  const last = lastHeights(own, spanOf);
  return own.find((entry) => covers(BigInt(entry.start), last.get(entry) ?? null, height));
}

/**
 * `startDatabase`'s `committedVersions`: per module id, the versions of its recorded revisions whose range (start to
 * last height) meets the committed heights S..cursor, in start order; none on a new database. The `core` entry's
 * versions are not module versions.
 */
export function committedVersions(
  history: readonly HistoryRow[],
  start: bigint,
  cursor: bigint | null,
): ReadonlyMap<string, readonly string[]> {
  const versions = new Map<string, string[]>();
  if (cursor === null) return versions;
  const rows = history
    .filter((row) => row.id !== CORE_ENTRY_ID)
    .sort((a, b) => (a.id === b.id ? (a.start < b.start ? -1 : 1) : a.id < b.id ? -1 : 1));
  const last = lastHeights(rows, (row) => row);
  for (const row of rows) {
    const end = last.get(row) ?? null;
    if (row.start > cursor || (end !== null && end < start)) continue;
    const list = versions.get(row.id) ?? [];
    if (!list.includes(row.version)) list.push(row.version);
    versions.set(row.id, list);
  }
  return versions;
}

/**
 * A row of `core_chain.config` as the configuration hash reads it: no `data`, only its hash.
 */
export interface ConfigHashRow {
  readonly id: string;
  readonly start: bigint;
  /** The stop as written; null when absent, and always for `core`. */
  readonly stop: bigint | null;
  readonly version: string;
  /** SHA-256 of the data fields' canonical encoding; null for a scheduled revision. */
  readonly dataHash: Uint8Array | null;
  /** The `table` items the revision provides. */
  readonly provides: readonly string[];
}

/** What the configuration hash's encoding starts with: its name and the version of its input's layout. */
const CONFIG_HASH_TAG = Object.freeze(["umbradb-config-hash", 1] as const);

/**
 * A process's configuration hash: SHA-256 of the canonical encoding of `["umbradb-config-hash", 1, rows]`, written as
 * `0x` and 64 lowercase hex digits. Each row of its `core_chain.config` is `[id, start, stop, version, data_hash,
 * provides]`, and the rows are sorted by id (UTF-8 bytes) and start, so they may be given in any order.
 *
 * Every data field of every revision counts (through `data_hash`), as do its heights, its version and the `table`
 * items it provides. Nothing operational or secret counts, since the history never records it.
 */
export function configHashOf(rows: readonly ConfigHashRow[]): string {
  const ordered = [...rows].sort((a, b) => utf8Order(a.id, b.id) || (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const encoded = encodeCanonical([
    ...CONFIG_HASH_TAG,
    ordered.map((row) => [row.id, row.start, row.stop, row.version, row.dataHash, [...row.provides]]),
  ]);
  return `0x${createHash("sha256").update(encoded).digest("hex")}`;
}

/**
 * When a module's stop may change: a changed stop is accepted when the recorded one is above the cursor and the new one
 * at or above it (no stop counts as above every cursor), since then the change affects only heights not yet processed.
 * A new stop at the cursor is how a restored history stops a module the configuration no longer runs.
 */
export function stopChangeAllowed(recorded: bigint | null, configured: bigint | null, cursor: bigint): boolean {
  return (recorded === null || recorded > cursor) && (configured === null || configured >= cursor);
}

/**
 * When a recorded row may be omitted: a row the configuration no longer lists is deleted, not rejected, when it starts
 * above the cursor or nothing has committed (a null cursor), since no stored data was processed with it.
 */
export function omissionAllowed(row: HistoryRow, cursor: bigint | null): boolean {
  return cursor === null || row.start > cursor;
}

/** How a finding names `entry`: its position, id and start. */
const refOf = (entry: CheckedEntry): EntryRef =>
  Object.freeze({ index: entry.index, id: entry.id, start: entry.start });

/** A finding at `path` in `entry` (null: the top level), its message prefixed with the path and the entry. */
function finding(
  rule: string,
  code: HistoryCode,
  path: string,
  entry: CheckedEntry | null,
  field: string | null,
  detail: string,
  about: Readonly<Record<string, unknown>> = {},
): HistoryFinding {
  const where = entry === null ? "" : ` (${entry.id} from ${entry.start})`;
  const ref = entry === null ? null : refOf(entry);
  const message = `${path}${where}: ${detail}`;
  return Object.freeze({ rule, code, path, entry: ref, field, message, about: Object.freeze(about) });
}

/** How a message names the cursor of an entry starting at or below it. */
const atOrBelow = (context: HistoryContext): string => `the revision starts at or below the cursor ${context.cursor}`;

/** A stop for a message. */
const stopText = (stop: bigint | null): string => (stop === null ? "no stop" : String(stop));

const asNumber = (height: bigint | null): number | null => (height === null ? null : Number(height));

/** `object`'s own value of `field`; absent (undefined) never equals a value, so a missing field differs. */
const own = (object: PlainObject, field: string): PlainData =>
  (Object.hasOwn(object, field) ? object[field] : undefined) as PlainData;

/** The started entries with their recorded rows. */
const startedRows = (context: HistoryContext) =>
  context.entries.flatMap((entry) => {
    const row = entry.started ? context.recorded(entry) : undefined;
    return row === undefined ? [] : [{ entry, row }];
  });

/** The history's checks, in the order their codes refuse (see the module comment). */
export const HISTORY_RULES: readonly HistoryRule[] = Object.freeze([
  {
    name: "listed",
    code: "missing-entry",
    check: (context) =>
      context.history
        .filter((row) => !context.listed(row) && !context.omissionAllowed(row, context.cursor))
        .map((row) => {
          const build = context.build(row.id);
          const hint =
            build === undefined
              ? `this build has no module ${row.id}, so no configuration of it can list the entry: run a build that ` +
                `carries ${row.id}, or leave it out by naming a history file (history: "./umbradb.history.json") and ` +
                "writing it with umbradb history export"
              : row.data === null
                ? `list it as recorded, a scheduled revision: versionEntry({ id: "${row.id}", start: ${row.start}, ` +
                  `version${row.stop === null ? "" : `, stop: ${row.stop}`} }) with its recorded version`
                : row.version === versionText(build)
                  ? "list it as recorded, with its builder and the settings it was recorded with"
                  : "list it as recorded: versionEntry({ id, start, version, config }) with its recorded version and " +
                    "data";
          return finding(
            "listed",
            "missing-entry",
            "entries",
            null,
            null,
            `the history records ${row.id} from ${row.start} (version ${row.version}), which the configuration does ` +
              "not list: an entry is identified by its id and start, and the configuration lists every entry the " +
              `history records that starts at or below the cursor ${context.cursor}, since the heights up to the ` +
              "cursor were processed with it (one that starts above the cursor may be omitted or moved); " +
              `${hint}`,
            { id: row.id, start: Number(row.start), version: row.version },
          );
        }),
  },
  {
    name: "recorded",
    code: "changes-past",
    check: (context) =>
      context.entries
        .filter((entry) => entry.started && context.recorded(entry) === undefined)
        .map((entry) =>
          finding(
            "recorded",
            "changes-past",
            `entries[${entry.index}]`,
            entry,
            null,
            `${atOrBelow(context)}, and the history records no such entry: the heights up to the cursor were ` +
              "processed without it, and the past cannot change; start it above the cursor, or resync into a " +
              "new database",
          ),
        ),
  },
  {
    name: "version",
    code: "changes-past",
    check: (context) =>
      startedRows(context).flatMap(({ entry, row }) => {
        const configured = versionText(entry.version);
        if (configured === row.version) return [];
        return [
          finding(
            "version",
            "changes-past",
            `entries[${entry.index}].version`,
            entry,
            "version",
            `${atOrBelow(context)} and names version ${configured}, where the history records ${row.version}: the ` +
              "heights up to the cursor were processed by that version, and the past cannot change; write the " +
              "revision as recorded — versionEntry({ id, start, version, config }) with its recorded version and " +
              "data — and add the new version as a revision from above the cursor, or resync into a new database",
            { recorded: row.version, configured },
          ),
        ];
      }),
  },
  {
    name: "data",
    code: "changes-past",
    check: (context) =>
      startedRows(context).flatMap(({ entry, row }) => {
        const base = `entries[${entry.index}].config`;
        const configured = context.recordedData(entry);
        if (row.data === null || configured === null) {
          return [
            finding(
              "data",
              "changes-past",
              base,
              entry,
              null,
              `${atOrBelow(context)}, and the history records no data for it (it was recorded as a scheduled ` +
                "revision, and no build recorded its settings before its start): its data cannot be compared, so the " +
                "past cannot be shown unchanged; resync into a new database",
            ),
          ];
        }
        const recorded = row.data;
        const only = Object.keys(recorded).filter((key) => !Object.hasOwn(configured, key));
        const fields = [...Object.keys(configured), ...only];
        return fields
          .filter((field) => !samePlainData(own(configured, field), own(recorded, field)))
          .map((field) => {
            const how = !Object.hasOwn(recorded, field)
              ? "the history records no such data field"
              : !Object.hasOwn(configured, field)
                ? "the history records this data field, which the configuration does not give"
                : "this data field differs from the history's";
            return finding(
              "data",
              "changes-past",
              pathOf(base, field),
              entry,
              field,
              `${atOrBelow(context)}, and ${how}: the heights up to the cursor were processed with the recorded ` +
                "data, and the past cannot change; write it as recorded, and put the change in a new revision " +
                "from above the cursor, or resync into a new database",
            );
          });
      }),
  },
  {
    name: "stop",
    code: "changes-past",
    check: (context) =>
      startedRows(context).flatMap(({ entry, row }) => {
        // A core revision's own stop is null, as its row's is (its stop is operational): never compared.
        const configured = ownStop(entry);
        if (configured === row.stop) return [];
        if (context.stopChangeAllowed(row.stop, configured, context.cursor as bigint)) return [];
        return [
          finding(
            "stop",
            "changes-past",
            `entries[${entry.index}].stop`,
            entry,
            "stop",
            `${atOrBelow(context)}, and its stop changes from ${stopText(row.stop)} to ${stopText(configured)}: a ` +
              "module's stop may change only while both the recorded and the new stop are above the cursor, since " +
              "the heights up to the cursor were processed with the recorded one; " +
              (entry.skipped === true
                ? "the configuration does not enable the module, and the history file is older than the database: write " +
                  "it again with umbradb history export"
                : "write the recorded stop"),
            { recorded: asNumber(row.stop), configured: asNumber(configured) },
          ),
        ];
      }),
  },
  {
    name: "build-version",
    code: "upgrade-required",
    check: (context) =>
      context.entries.flatMap((entry) => {
        if (entry.skipped === true || entry.buildVersion) return [];
        if (!covers(BigInt(entry.start), context.last(entry), context.next)) return [];
        const build = context.build(entry.id) as string | CoreVersion;
        const height =
          context.cursor === null
            ? `S, the first height of a new database (${context.next})`
            : `cursor + 1 (${context.next}), the first height this process would run`;
        return [
          finding(
            "build-version",
            "upgrade-required",
            `entries[${entry.index}].version`,
            entry,
            "version",
            `the revision covering ${height} names version ${versionText(entry.version)}, and this build carries ` +
              `${versionText(build)}: a build runs only the versions it carries; run the ` +
              `build that carries ${versionText(entry.version)} until it stops where the revision ends, or schedule ` +
              "this build's version as a revision from a height above the cursor",
            { id: entry.id, start: entry.start, needed: entry.version, build, height: context.next },
          ),
        ];
      }),
  },
  {
    name: "sweep-off",
    code: "development-opt-in-required",
    check: (context) =>
      context.entries.flatMap((entry) => {
        const last = context.last(entry);
        const runs = context.cursor === null || last === null || last > context.cursor;
        const off = entry.id === CORE_ENTRY_ID && entry.settings?.sweep === "off";
        if (context.developmentOptIn || !off || !runs) return [];
        return [
          finding(
            "sweep-off",
            "development-opt-in-required",
            pathOf(`entries[${entry.index}].config`, "sweep"),
            entry,
            "sweep",
            'sweep: "off" is a development-only feature, and the process\'s core revision does not set ' +
              "developmentOptIn: true: development-only features run only under the development opt-in; set " +
              "developmentOptIn: true in the latest core revision of this build for " +
              "development, or keep the sweep on",
          ),
        ];
      }),
  },
]);

/** `groups` flattened and sorted by entry (the top level first), each entry's in the rules' order. */
function ordered(groups: readonly (readonly HistoryFinding[])[]): HistoryFinding[] {
  const rank = (found: HistoryFinding): number => (found.entry === null ? -1 : found.entry.index);
  return groups.flat().sort((a, b) => rank(a) - rank(b));
}

/** A key of `(id, start)`. */
const keyOf = (id: string, start: bigint): string => `${id}\u0000${start}`;

/** What the rules check, from the input; throws the caller's errors and the cursor's refusals of the configuration. */
function contextOf(input: HistoryInput, options: HistoryOptions): HistoryContext {
  const { config, cursor } = input;
  if (cursor !== null && typeof cursor !== "bigint") {
    throw new Error(
      `checkHistory: the cursor ${String(cursor)} is neither null (a new database) nor a height (a bigint): the ` +
        "runner passes the blocks table's last committed height, read after opening the database",
    );
  }
  const start = BigInt(config.start);
  if (cursor !== null && cursor < start) {
    throw new Error(
      `checkHistory: the cursor ${cursor} is below S (${start}): the first commit is at S, so the last committed ` +
        "height is at least S, and a database that has committed nothing has the cursor null",
    );
  }
  const entries = entriesAtCursor(config, cursor);
  const { process } = input;
  const rows = new Map(input.history.map((row) => [keyOf(row.id, row.start), row]));
  const listed = new Set(entries.map((entry) => keyOf(entry.id, BigInt(entry.start))));
  const builds = new Map<string, string | CoreVersion>([[CORE_ENTRY_ID, buildCoreVersion()]]);
  for (const declaration of [...input.declarations.core, ...input.declarations.user]) {
    builds.set(declaration.id, declaration.version);
  }
  const last = lastHeights(entries, spanOf);
  return {
    file: config.file,
    cursor,
    entries,
    history: input.history,
    next: cursor === null ? start : cursor + 1n,
    developmentOptIn: process.settings?.developmentOptIn === true,
    recorded: (entry) => rows.get(keyOf(entry.id, BigInt(entry.start))),
    listed: (row) => listed.has(keyOf(row.id, row.start)),
    build: (id) => builds.get(id),
    last: (entry) => last.get(entry as PlacedEntry) ?? null,
    recordedData: options.recordedData ?? recordedData,
    stopChangeAllowed: options.stopChangeAllowed ?? stopChangeAllowed,
    omissionAllowed: options.omissionAllowed ?? omissionAllowed,
  };
}

/** The findings of `options.rules` (every rule unless given) for `input`, in entry order, without refusing. */
export function historyFindings(input: HistoryInput, options: HistoryOptions = {}): HistoryFinding[] {
  const context = contextOf(input, options);
  return ordered((options.rules ?? HISTORY_RULES).map((rule) => rule.check(context)));
}

/** The refusal of `findings`, all of one code. */
function refusal(code: HistoryCode, findings: readonly HistoryFinding[], context: HistoryContext): UmbraError {
  const where = context.file === null ? "the configuration" : `the configuration ${context.file}`;
  const what = {
    "missing-entry": "omits entries the history records at or below the cursor",
    "changes-past": "changes the past",
    "upgrade-required": "needs another build",
    "development-opt-in-required": "uses a development-only feature without the development opt-in",
  }[code];
  const base = { file: context.file, cursor: context.cursor, findings: Object.freeze([...findings]) };
  const extra =
    code === "missing-entry"
      ? { missing: findings.map(({ about: { id, start } }) => Object.freeze({ id, start })) }
      : code === "upgrade-required"
        ? {
            height: context.next,
            entries: findings.map(({ about: { id, start, needed, build } }) =>
              Object.freeze({ id, start, needed, build }),
            ),
          }
        : code === "development-opt-in-required"
          ? { feature: "sweep-off" }
          : {};
  const message = `${where} ${what}: ${findings.map((found) => found.message).join("; ")}`;
  return new UmbraError(code, message, { ...extra, ...base });
}

/**
 * Checks the configuration against the history at the cursor (see the module comment) and returns what startup goes on
 * with; throws the first code with findings (`missing-entry`, `changes-past`, `upgrade-required`,
 * `development-opt-in-required`; not retryable) with every finding of it in `details.findings` — and, before any rule,
 * `entriesAtCursor`'s `invalid-configuration`, and an `Error` for a cursor that is no height or is below S (the
 * caller's error).
 */
export function checkHistory(input: HistoryInput, options: HistoryOptions = {}): HistoryCheck {
  const context = contextOf(input, options);
  const rules = options.rules ?? HISTORY_RULES;
  for (const code of CODES) {
    const findings = ordered(rules.filter((rule) => rule.code === code).map((rule) => rule.check(context)));
    if (findings.length > 0) throw refusal(code, findings, context);
  }
  const writes = context.entries.flatMap((entry): HistoryRow[] => {
    const row = rowOf(entry, context.recordedData);
    const recorded = context.recorded(entry);
    if (entry.started) {
      // As recorded (the rules saw to it), but for a module's stop changed above the cursor: that is re-recorded.
      const restopped = recorded !== undefined && recorded.stop !== row.stop;
      return restopped ? [Object.freeze({ ...recorded, stop: row.stop })] : [];
    }
    return recorded !== undefined && sameRow(recorded, row) ? [] : [row];
  });
  // Every omitted row the `listed` rule did not reject.
  const deletes = context.history.filter((row) => !context.listed(row) && context.omissionAllowed(row, context.cursor));
  return Object.freeze({
    start: BigInt(input.config.start),
    cursor: input.cursor,
    entries: context.entries,
    process: input.process,
    developmentOptIn: context.developmentOptIn,
    graphEntries: Object.freeze(graphEntries(context.entries)),
    committedVersions: committedVersions(input.history, BigInt(input.config.start), input.cursor),
    writes: Object.freeze(writes),
    deletes: Object.freeze(deletes),
  });
}

/** Two rows record the same: stop, version and data (the hash follows from the data). */
function sameRow(a: HistoryRow, b: HistoryRow): boolean {
  const data = a.data === null || b.data === null ? a.data === b.data : samePlainData(a.data, b.data);
  return a.stop === b.stop && a.version === b.version && data;
}

/** `resolveGraph`'s input from a history check and the build's declarations. */
export function graphInputOf(check: HistoryCheck, declarations: DeclarationSet<ModuleDeclaration>): GraphInput {
  return {
    declarations,
    start: check.start,
    entries: check.graphEntries,
    developmentOptIn: check.developmentOptIn,
    cursor: check.cursor,
  };
}
