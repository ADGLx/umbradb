/**
 * What both sync modules do alike: the registry of their submodules and the builder a submodule registers, which names
 * are published, the start and the generation published at every height, the date map, the module's record in its
 * folder, the manifest and file routes, the `generations` topic's message, and the log of the add-on's answer
 * backends; and the builder of a tree's paths a path submodule registers (`./paths/`). Server code: the table layer's
 * own index (`../index.ts`), which a wallet bundles, does not export it. Imports nothing of UmbraDB.
 */

export * from "./builder.js";
export * from "./registry.js";
export * from "./names.js";
export * from "./window.js";
export * from "./record.js";
export * from "./default-folder.js";
export * from "./date-map.js";
export * from "./topic.js";
export * from "./sync-module.js";
export * from "./routes.js";
export * from "./backends.js";
export * from "./paths/index.js";
