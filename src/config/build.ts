/**
 * The build's versions. `UMBRADB_VERSION` is the release (`package.json`'s `version`): answers, backups and the API
 * documents carry it, and no database records it. The core version is what `coreEntry` fills in: the configuration
 * history records it for every `core` revision, and the version check compares it. It is `CORE_VERSION` and each ledger
 * package, so a release that changes neither leaves every synced database as it is. Each module has its own version
 * too, for the same reason.
 *
 * The versions are constants, not read from `package.json` at run time, because `coreEntry` also runs where no file can
 * be read: in the browser build, the configuration is bundled into the page. `test/config/builders.test.ts` keeps
 * `UMBRADB_VERSION` equal to `package.json`'s `version`. The ledger versions are the releases of
 * `../ledger/releases.ts`, constants for the same reason. Each package is identified by the SHA-256 of its manifest, and
 * `../ledger/identity.ts` checks the files against it at startup.
 */

import { LEDGER_RELEASES } from "../ledger/releases.js";

/**
 * A ledger version: a major version, or a v9 release candidate that a runtime built and that gives other state roots
 * than the final release, each a package of its own: `v9-rc3`, ledger v9 as runtime 2.0 built it
 * (`ledger-9.1.0.0-rc.3`), and `v9-rc5`, as runtime 2.1.0 built it (`ledger-9.1.0.0-rc.5`, `midnight-node`
 * 2.1.0-rc.4). `v9` is `ledger-9.1.0.1`, which runtime 2.1.100 (`midnight-node` 2.1.101) builds.
 */
export type LedgerName = "v8" | "v9-rc3" | "v9-rc5" | "v9" | "v10";

/** One WASM package of a ledger version, identified by its content hash. */
export type LedgerPackageIdentity = {
  readonly name: string;
  readonly version: string;
  /** SHA-256 of the package, `0x`-prefixed lowercase hex. */
  readonly sha256: string;
};

/** A ledger version the build carries: its release name (`versionName`) and its packages. */
export type CoreLedgerVersion = {
  readonly ledger: LedgerName;
  readonly versionName: string;
  readonly packages: readonly LedgerPackageIdentity[];
};

/**
 * The core version, which is the `core` entry's `version`: `CORE_VERSION` and, for each ledger version the build
 * carries, its release name and packages.
 */
export type CoreVersion = {
  /** `CORE_VERSION`, under the name the configuration history records it with. */
  readonly umbradb: string;
  readonly ledgers: readonly CoreLedgerVersion[];
};

/** This build's UmbraDB version: `package.json`'s `version`. No database records it. */
export const UMBRADB_VERSION = "0.20.0";

/**
 * The core's own version, the core version's `umbradb`. It changes when the core's settings or what it records change
 * in a way a synced database must be told of, not with `UMBRADB_VERSION`.
 */
export const CORE_VERSION = "0.10.0";

/**
 * This build's core version, as a new plain object at every call, so no caller's change reaches another's.
 *
 * Its `ledgers` lists the ledger versions the build carries, one item each, in version order: v8, then v9 as runtime
 * 2.0 built it (rc.3), then v9 as runtime 2.1.0 built it (rc.5), then v9 (9.1.0.1). Each item has the release name of
 * its adapter (`versionName`) and each package's name, version and SHA-256.
 *
 * A build that changes a ledger package is a new core version. An existing database then needs a `versionEntry` for
 * the old one and a revision starting above the cursor.
 */
export function buildCoreVersion(): CoreVersion {
  return {
    umbradb: CORE_VERSION,
    ledgers: (Object.keys(LEDGER_RELEASES) as (keyof typeof LEDGER_RELEASES)[]).map((ledger) => ({
      ledger,
      versionName: LEDGER_RELEASES[ledger].versionName,
      packages: LEDGER_RELEASES[ledger].packages.map(({ name, version, sha256 }) => ({ name, version, sha256 })),
    })),
  };
}
