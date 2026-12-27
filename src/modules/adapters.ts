/**
 * Turns validated declarations (`./validation.ts`) into the database API's inputs: the modules of the schema plan
 * (`planSchemas`, `src/db/roles.ts`) and the parts the migration runner runs (`startDatabase`, `src/db/migrate.ts`).
 * Which declarations go in, and in which order, comes from the requirement graph's `modules` (`./graph.ts`); the
 * runner runs them.
 */

import type { SchemaWriteHandle } from "../db/api.js";
import { UmbraError } from "../db/errors.js";
import { type MigrationPart, OWN_PARTS } from "../db/migrate.js";
import { planSchemas, type SchemaItem, type SchemaModule, type SchemaPlan, type SkippedModule } from "../db/roles.js";
import type { TableIndexRequest } from "../db/table-indexes.js";
import type { ContentDefinedTables } from "../determinism/contents-hash.js";
import { type ItemDeclaration, type ModuleDeclaration, type ProcessContext, requirementsOf } from "./declaration.js";

/**
 * An item as the schema plan reads it: its name and, for a `table` item, its schema, tables, `deterministic` flag and
 * content-defined tables.
 */
function schemaItem(item: ItemDeclaration): SchemaItem {
  if (item.table === undefined) return { name: item.name };
  const { schema, tables, deterministic, contentDefined } = item.table;
  return {
    name: item.name,
    table: {
      schema,
      tables,
      ...(deterministic === false ? { deterministic } : {}),
      ...(contentDefined === undefined ? {} : { contentDefined }),
    },
  };
}

/**
 * The content-defined tables `declarations` declare, each item's once, with their schema and content function: what a
 * contents hash computed outside a process's schema plan is given (the exported `contentsHash`).
 */
export function declaredContentDefined(declarations: readonly ModuleDeclaration[]): ContentDefinedTables[] {
  const out = new Map<string, ContentDefinedTables>();
  for (const declaration of declarations) {
    for (const item of declaration.provides) {
      const declared = item.table?.contentDefined;
      if (item.table === undefined || declared === undefined || out.has(item.name)) continue;
      out.set(item.name, { schema: item.table.schema, tables: [...declared.tables], content: declared.content });
    }
  }
  return [...out.values()];
}

/** What the schema plan reads of a declaration: id, requirements (optional ones too), items with their tables, migrations. */
export function schemaModule(declaration: ModuleDeclaration): SchemaModule {
  return {
    id: declaration.id,
    // Optional items too: their names are checked, and their providers' functions granted when present.
    requires: requirementsOf(declaration),
    provides: declaration.provides.map(schemaItem),
    migrations: declaration.migrations.map(({ id, sql }) => ({ id, sql })),
  };
}

/**
 * The schema plan's modules for `declarations`: all of them except UmbraDB's own parts with reserved schemas
 * (`OWN_PARTS`: `core-chain`, `core-digest`), which run as the writer's login and get no module schema.
 */
export function schemaModules(declarations: readonly ModuleDeclaration[]): SchemaModule[] {
  return declarations.filter((declaration) => !OWN_PARTS.includes(declaration.id)).map(schemaModule);
}

/**
 * The schema plan for one database's parts. Runs `planSchemas` on its modules ({@link schemaModules}) and also puts the
 * item names of the own parts (`core-chain`, `core-digest`) in the plan's single namespace, so no module can use one of
 * them (`db`, `config`, …) as its id; such a module is a `schema-collision`. `declarations` are the requirement graph's
 * `modules` (`./graph.ts`): every part of the database, in startup order.
 */
export function schemaPlan(declarations: readonly ModuleDeclaration[]): SchemaPlan {
  const own = declarations
    .filter((declaration) => OWN_PARTS.includes(declaration.id))
    .map(({ id, provides }) => ({ id, provides: provides.map(({ name }) => ({ name })) }));
  return planSchemas(schemaModules(declarations), own);
}

/**
 * The modules of `entries` the configuration does not enable (`skipped`, `src/config/validate.ts`), each with the
 * `table` items `rows`, the recorded history, says its revisions provide: the build may have no declaration to ask.
 */
export function skippedModules(
  entries: readonly { readonly id: string; readonly skipped?: true }[],
  rows: readonly { readonly id: string; readonly provides: readonly string[] }[],
): SkippedModule[] {
  const ids = new Set(entries.filter((entry) => entry.skipped === true).map((entry) => entry.id));
  return [...ids].map((id) => ({
    id,
    items: [...new Set(rows.filter((row) => row.id === id).flatMap((row) => row.provides))],
  }));
}

/**
 * `declaration`'s table indexes, each with its item's schema from the `table` item a module of `modules` (the
 * requirement graph's) provides. Leaves out an index on a `mayUse` item no module provides: it is built once one does.
 * Refuses with `invalid-declaration` any other item no module provides as a table, or a table the item does not list.
 */
export function tableIndexRequests(
  declaration: ModuleDeclaration,
  modules: readonly ModuleDeclaration[],
): TableIndexRequest[] {
  const mayUse = declaration.mayUse ?? [];
  return (declaration.tableIndexes ?? []).flatMap((index, position) => {
    const field = `tableIndexes[${position}]`;
    const table = modules
      .flatMap((module) => module.provides)
      .find((item) => item.name === index.item && item.table !== undefined)?.table;
    if (table === undefined && mayUse.includes(index.item)) return [];
    if (table === undefined || !table.tables.includes(index.table)) {
      const why =
        table !== undefined
          ? `${index.item}'s tables are ${table.tables.join(", ")}`
          : `no module of this database provides ${index.item} as a table item`;
      const message = `module ${declaration.id}: ${field} indexes ${index.item}'s table ${index.table}, but ${why}`;
      throw new UmbraError("invalid-declaration", message, {
        module: declaration.id,
        field,
        expected: "a table of a table item the module requires",
      });
    }
    return [
      {
        schema: table.schema,
        table: index.table,
        columns: [...index.columns],
        ...(index.where === undefined ? {} : { where: index.where }),
        ...(index.params === undefined ? {} : { params: [...index.params] }),
      },
    ];
  });
}

/**
 * The part of a declaration the migration runner runs: its id, version, `requiresResync` as declared, its migrations,
 * and its `on-start-db` callback. The callback is called as a method of `points`, with `context` (the module's process
 * context) and the schema write handle the runner opens (`src/db/write-handles.ts`); its errors pass through unchanged.
 */
export function migrationPart(declaration: ModuleDeclaration, context: ProcessContext): MigrationPart {
  const { points } = declaration;
  const setup = points["on-start-db"];
  return {
    id: declaration.id,
    version: declaration.version,
    ...(declaration.requiresResync === undefined ? {} : { requiresResync: declaration.requiresResync }),
    migrations: declaration.migrations.map(({ id, sql }) => ({ id, sql })),
    ...(setup === undefined ? {} : { onStartDb: (w: SchemaWriteHandle) => setup.call(points, context, w) }),
  };
}
