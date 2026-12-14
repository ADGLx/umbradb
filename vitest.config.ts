import { configDefaults, defineConfig } from "vitest/config";

/**
 * UmbraDB test + coverage configuration.
 *
 * Behaviour of `vitest run` is unchanged from the pre-config defaults (default `forks` pool,
 * default `**​/*.{test,spec}.ts` include, no global setup) — this file exists to add the
 * **coverage gate**. `src/` behaviour is untouched; coverage only READS `src`.
 *
 * ── Coverage floors ──────────────────────────────────────────────────────────────────────────────────────────────
 * Lines and branches, per directory, not per file: one small file swings too far on a single untested path. The
 * repo-wide floor (85 lines / 78 branches) covers the included files no glob below matches; vitest-4 semantics: a file
 * matched by a glob threshold is checked ONLY against that glob (the global thresholds are NOT inherited), and glob
 * keys must be real patterns.
 */

// The floors of `src/`, each added with the directory it
// covers. The canonical encoding, the contents hash and digests decide whether two databases agree, so they are held
// above the default.
const CORE_ARCH = {
  "**/src/determinism/**": { lines: 95, branches: 90 },
  // The default for `src/**`, added with the database API's directory.
  "**/src/db/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the modules' directory.
  "**/src/modules/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the configuration's directory.
  "**/src/config/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the runner's directory.
  "**/src/runner/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the `umbradb` command's directory.
  "**/src/cli/**": { lines: 90, branches: 85 },
  "**/src/backup/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the backbone parts' directory (`core-digest`,
  // `core-block-commit`'s cursor table).
  "**/src/backbone/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the node client's directory.
  "**/src/node/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the admin endpoints' directory.
  "**/src/admin/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the library entry's directory.
  "**/src/library/**": { lines: 90, branches: 85 },
  // Public modules shipped with the package (token-metadata): the default for `src/**`.
  "**/src/features/**": { lines: 90, branches: 85 },
  "**/src/private-sync/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the token standards' directory (oz-cft).
  "**/src/standards/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the ledger adapters' directory.
  "**/src/ledger/**": { lines: 90, branches: 85 },
  // The default for `src/**`, added with the block trace's directory.
  "**/src/trace/**": { lines: 90, branches: 85 },
  // The test tape: not in the package, but the tests of ingest, faults and differentials stand on it, so it
  // is measured and held to the default like `src/**`.
  "**/tools/tape/**": { lines: 90, branches: 85 },
  // The storage helpers (held above the default like determinism), added with the cursor table.
  "**/src/helpers/**": { lines: 95, branches: 90 },
  // The `deterministic_postgresql` component, held above the default like determinism.
  "**/src/deterministic-postgresql/**": { lines: 95, branches: 90 },
} as const;

// A shard's coverage is partial, so floors are checked only after `--merge-reports`. Read from Vitest's own arguments,
// not the environment, which test workers inherit: tests that import this config must see the floors.
const coverageShard = process.argv.some((arg) => arg === "--shard" || arg.startsWith("--shard="));

export default defineConfig({
  test: {
    // TransactionHistory's source and tests are kept in `legacy/transaction-history/`, outside the build, the package
    // and this run; that folder has its own configuration for a run by hand.
    exclude: [...configDefaults.exclude, "legacy/**"],
    // Teardown budget. `registerSuiteLifecycle`'s afterAll already sets 60s explicitly because
    // `container.stop()` can exceed the 10s default under heavy host load; suites with a plain
    // inline afterAll inherit this global so coverage-instrumented,
    // fully-parallel runs don't flake on teardown. Inline explicit timeouts still win.
    hookTimeout: 60_000,
    // Each test's budget, for the same reason: Vitest's
    // default of 5 s is a unit test's. The database suites' tests — a fresh PostgreSQL database or PGlite engine,
    // migrations, several transactions through Docker's port proxy — take 0.2–3 s on a quiet machine and over 5 s on a
    // loaded one (the plan's Phase 3 "Load-sensitive tests": `test/db/migrate.test.ts`,
    // `test/config/history-database.test.ts`, `test/deterministic-postgresql/checks.test.ts`, … each failing at
    // 5,000–5,023 ms and passing alone), as do the static scans that parse every source file. The slowest such test
    // measured 10.1 s in a full run at a median load average of 61 (peak 95), and 21.0 s at a median of 77 (peak 100)
    // (2026-10-26); 60 s is about three times that. A test that really hangs still fails, at 60 s
    // (`test/timeouts/timeouts.test.ts`). A test that waits longer on purpose keeps its own, larger timeout.
    //
    // The pool keeps Vitest's default size (one worker fewer than the CPUs; 15 here, 3 on a 4-CPU CI runner). Measured
    // under the same load (load average 20 at the start, 61 at the median): capped at 8 workers the tests' tail was
    // shorter (99th percentile 17 s instead of 27 s) but the run 28 % longer (773 s instead of 604 s), and with the
    // budget above neither run failed, so there is no cap. On a crowded machine, `npm run test:conformance --
    // --maxWorkers=<n>` sets one for a run.
    testTimeout: 60_000,
    // Node 24's V8 can abort a worker ("Check failed: jit_page.has_value()") while freeing a Wasm-to-JS wrapper it
    // tiered up (PGlite's, the ledger's). Never tiering wrappers up avoids that path; Wasm code itself still tiers up.
    execArgv: ["--wasm-wrapper-tiering-budget=2147483647"],
    coverage: {
      provider: "v8",
      // Setting `include` also makes Vitest report every matching file no test loaded, at 0 %, so such a file is held
      // to its floor like any other.
      include: ["src/**/*.ts", "tools/**/*.ts"],
      exclude: [
        "src/**/index.ts",
        // The `umbradb` command's `bin` entry runs only as a process of its own (`test/cli/umbradb.test.ts`, the pack
        // smoke test), outside coverage; what it calls, `runMain`, is covered.
        "src/cli/main.ts",
        "tools/**/index.ts",
        // The tape command's entry runs only as a process of its own (`test/tape/command.test.ts`); what it calls,
        // `runTapeCommand`, is covered.
        "tools/tape/main.ts",
        // The admin worker thread's entry runs only as a thread of its own (`test/admin/`); what it runs, `serveAdmin`,
        // is covered on the main thread too.
        "src/admin/worker.ts",
        // The ledger worker thread's entry runs only as a thread of its own (`test/ledger/worker-host.test.ts`, the
        // process tests); what it runs, the engine and the bridge, is covered on the main thread too.
        "src/ledger/worker/entry.ts",
        // The ledger worker thread's main, moved out of `entry.ts` so another entry can run it
        // (`runLedgerWorker`, internal: UmbraDB's own entry and the tests' entries call it): it too runs only as a
        // thread of its own; the engine it runs, ledger tasks included, is covered on the main thread
        // (`test/ledger/ledger-tasks.test.ts`).
        "src/ledger/worker/run.ts",
        // TransactionHistory, kept outside the run. Vitest matches these globs anywhere in a
        // file's path, so `src/**/*.ts` above would also take in `legacy/transaction-history/src/` if a test loaded it.
        "legacy/**",
        // The browser build (`browser/`): its code runs in Chrome's workers, which Node.js's coverage does
        // not see; `test/browser/` holds it (headless Chrome; its replacements of Node.js against Node.js's own). The
        // match anywhere would otherwise take `browser/src/` in, held to `src/**`'s floors by its Node.js tests alone.
        "browser/**",
      ],
      reporter: coverageShard ? ["text-summary"] : ["text", "json-summary", "html"],
      reportsDirectory: "./coverage",
      thresholds: coverageShard ? undefined : {
        // Repo-wide floor, over the included files no glob of CORE_ARCH matches.
        lines: 85,
        branches: 78,
        ...CORE_ARCH,
      },
    },
  },
});
