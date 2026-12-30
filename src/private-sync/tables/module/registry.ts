/**
 * The snapshot registry of a sync module: one per sync module, which the module publishes as a `process` item
 * (`mod-shielded-registry`). A submodule requires the item, so it cannot start without its sync module, and registers
 * from its own `on-start-api`: its module id, the parts of the names it gives (a name's file, its table, or both), and
 * its builder (`./builder.ts`). The registry closes to registrations when the sync module starts its first build.
 *
 * A name's file and its table may be two submodules' (`commitments`: the file of `mod-shielded-commitments`, the table
 * of `mod-shielded-outputs`). The date map is the sync module's own: no submodule registers it.
 */

import { describeName, type SyncModule, tableOfName } from "../manifest.js";
import type { SubmoduleBuilder } from "./builder.js";
import { MODULE_RECORD } from "./record.js";

/** A part of a name: its public file, or its table. */
export type NamePart = "file" | "table";

/** The names the sync module writes itself. */
export const MODULE_OWN_NAMES: readonly string[] = Object.freeze(["date-map"]);

/** What the sync module keeps in its folder under its own names: a submodule's folder, named by its id, cannot be one. */
const MODULE_OWN_ENTRIES: readonly string[] = Object.freeze([...MODULE_OWN_NAMES, MODULE_RECORD]);

/** What a submodule registers. */
export interface SubmoduleRegistration {
  /** The submodule's module id. */
  readonly id: string;
  /** Per name it gives, the parts it gives of it. */
  readonly names: Readonly<Record<string, readonly NamePart[]>>;
  readonly builder: SubmoduleBuilder;
}

/** A registration refused, naming why. */
export class RegistrationError extends Error {
  override readonly name = "RegistrationError";
}

/** The registry of one sync module (see the module comment). */
export class SubmoduleRegistry {
  readonly module: SyncModule;
  readonly #registrations: SubmoduleRegistration[] = [];
  /** `name/part` → the submodule that gives it. */
  readonly #parts = new Map<string, string>();
  #closed = false;

  constructor(module: SyncModule) {
    this.module = module;
  }

  /**
   * Registers a submodule. Throws a {@link RegistrationError} once the registry is closed, for an id registered
   * already or one the module's folder keeps for itself, a name the module does not have or writes itself, a table part of a name with no table, no part, and a
   * part another registration gives.
   */
  register(registration: SubmoduleRegistration): void {
    if (this.#closed) throw new RegistrationError(`${this.module} started its first build: ${registration?.id} registers too late`);
    const { id, names, builder } = registration ?? ({} as SubmoduleRegistration);
    if (typeof id !== "string" || id === "") throw new RegistrationError("a submodule registers with its module id");
    if (MODULE_OWN_ENTRIES.includes(id)) throw new RegistrationError(`${id}: ${this.module} keeps its own ${id} in its folder, where a submodule's folder is its id`);
    if (this.#registrations.some((r) => r.id === id)) throw new RegistrationError(`${id} is registered with ${this.module} already`);
    for (const fn of ["start", "block", "close"] as const) {
      if (typeof builder?.[fn] !== "function") throw new RegistrationError(`${id}'s builder has no ${fn}`);
    }
    const entries = Object.entries(names ?? {});
    if (entries.length === 0) throw new RegistrationError(`${id} registers no name of ${this.module}`);
    const parts: [string, NamePart][] = [];
    for (const [name, given] of entries) {
      if (MODULE_OWN_NAMES.includes(name)) throw new RegistrationError(`${id}: ${this.module} writes ${name} itself`);
      let description;
      try {
        description = describeName(this.module, name);
      } catch {
        throw new RegistrationError(`${id}: ${this.module} has no name ${name}`);
      }
      const list = [...new Set(given)];
      if (list.length === 0) throw new RegistrationError(`${id} gives no part of ${name}`);
      for (const part of list) {
        if (part !== "file" && part !== "table") throw new RegistrationError(`${id}: ${String(part)} is not a part of a name (file or table)`);
        if (part === "table" && tableOfName(description) === undefined) throw new RegistrationError(`${id}: ${name} has no table`);
        const holder = this.#parts.get(`${name}/${part}`);
        if (holder !== undefined) throw new RegistrationError(`${id}: the ${part} of ${name} is ${holder}'s already`);
        parts.push([name, part]);
      }
    }
    for (const [name, part] of parts) this.#parts.set(`${name}/${part}`, id);
    this.#registrations.push(Object.freeze({ id, names: Object.freeze(Object.fromEntries(entries.map(([n, p]) => [n, Object.freeze([...new Set(p)])]))), builder }));
  }

  /** The registrations, in registration order. */
  get registrations(): readonly SubmoduleRegistration[] {
    return [...this.#registrations];
  }

  /** The submodule that gives `part` of `name`, if one registered it. */
  holder(name: string, part: NamePart): string | undefined {
    return this.#parts.get(`${name}/${part}`);
  }

  /** Whether registrations are closed. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Closes the registry to registrations: called when the sync module starts its first build. */
  close(): void {
    this.#closed = true;
  }
}
