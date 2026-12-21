# UmbraDB third-party component inventory (SBOM)

Every third-party component UmbraDB depends on, grouped by ecosystem. Grounded in the real
manifests in this repo (paths cited per section). The **Pinning** column records *how* each
component is fixed — this is the security signal: `sha256` / image `@sha256:` digest / exact git
`rev` are tamper-evident; a semver `range` or a floating git `ref` is not (the resolved version or
locked rev is the real pin behind a range).

- **Project license:** Apache-2.0 (`LICENSE`, `NOTICE` — Copyright 2026 Charles Hoskinson).
- **npm totals:** 19 direct (5 runtime + 14 dev) · **307 packages total** in `package-lock.json`
  (lockfileVersion 3) · **307/307 resolved from `registry.npmjs.org` with a `sha512` integrity
  hash** · 5 packages declare an install script (all dev/optional — see npm-dev note).
- **Nix:** 6 flake inputs (5 locked + 1 source-only) · 3 pinned release binaries (sha256) ·
  2 Docker images (digest) · ~15 nixpkgs packages.
- **Test image:** 1 Docker image (digest), the PostgreSQL of the tests, benchmarks and pack smoke test (§5).
- **Lean:** toolchain `v4.32.0` · 9 Lake packages (mathlib + 8 transitive), each an exact git rev.
- **Vendored ledger WASM:** 2 runtime packages (ledger v8, v9) built in this repository from pinned
  `midnight-ledger` commits plus the patches in `vendor/ledger/`, every output file pinned by SHA-256 and rebuilt
  and compared by CI (§9).
- **Vendored IPIR+SP crates:** 5 Rust crates copied from one `valargroup/ipir-sp` commit into
  `native/ipir-sp/vendor/`, with the patches of `native/ipir-sp/patches/` applied, and 295 crates.io packages in their
  `Cargo.lock`, each with a checksum (§10). Not in the npm package. One binary is built from them and committed: the
  wallet's WebAssembly, `native/ipir-sp/wasm/ipir-sp-client.wasm`, rebuilt and compared by CI (§10).

---

## 1. npm — runtime dependencies

Source: `package.json` (`dependencies`) + resolved from `package-lock.json`. All five are
**zero-dependency** packages (`ws`'s optional peers `bufferutil` and `utf-8-validate` are not
installed), so the entire *runtime* trust surface is these five nodes. `@electric-sql/pglite`
and `ws` are pinned exactly, at the versions their characterization tests in
`test/dependencies/` run against.

| Component | Version/Pin | Pinning | Source | Integrity (sha512, truncated) | License | Purpose | Update-watch |
|---|---|---|---|---|---|---|---|
| `@electric-sql/pglite` | **0.5.10** | exact (no caret) | registry.npmjs.org | `sha512-tXc/25U3…hCOBYw==` | Apache-2.0 | PostgreSQL compiled to WASM — the in-process database backend (Node.js and browser) | PGlite releases / advisories |
| `postgres` | `^3.4.10` → **3.4.11** | range → locked | registry.npmjs.org | `sha512-Nq+91BoO…/CA2CA==` | Unlicense | The Postgres client driver | GH advisories / `npm audit` on `postgres` |
| `typescript` | `^5.9.0` → **5.9.3** | range → locked | registry.npmjs.org | `sha512-jl1vZzPD…M5TgSw==` | Apache-2.0 | Compiler API for `umbradb config check`; also typechecking (`tsc --noEmit`), `.d.ts` | TS releases / advisories |
| `ws` | **8.23.0** | exact (no caret) | registry.npmjs.org | `sha512-wCkmX8QM…qjVnoQ==` | MIT | WebSocket server of the process transport, with opt-in mutual TLS | ws releases / advisories |
| `zod` | `^4.6.7` → **4.6.7** | range → locked | registry.npmjs.org | `sha512-g8W2D2kU…+3CGwg==` | MIT | Runtime schema validation (settings schemas, messages, stored/loaded state) | advisories / `npm audit` on `zod` |

---

## 2. npm — direct dev dependencies

Source: `package.json` (`devDependencies`) + resolved from `package-lock.json`. Build/test/docs
tooling only — never shipped in the runtime path.

| Component | Version/Pin | Pinning | Source | Integrity (truncated) | License | Purpose | Update-watch |
|---|---|---|---|---|---|---|---|
| `esbuild` | **0.28.2** | exact (no caret) | registry.npmjs.org | `sha512-HKVLS8dv…h32wIA==` | MIT | Bundler for the browser build (page and workers with WASM assets) | esbuild releases / advisories |
| `@types/ws` | **8.18.2** | exact (no caret) | registry.npmjs.org | `sha512-67MQl+fp…iVd0/w==` | MIT | Type declarations for `ws` | DefinitelyTyped |
| `vitest` | **4.1.12** | exact (no caret) | registry.npmjs.org | `sha512-5eWdz2yb…u0NiWA==` | MIT | Test runner (conformance + live tiers) | vitest releases / advisories |
| `tsx` | **4.23.15** | exact (no caret) | registry.npmjs.org | `sha512-Yiex1Ovn…mtwxKw==` | MIT | TS execution for the `bench` scripts | advisories (pulls `esbuild`) |
| `typedoc` | **0.28.20** | exact (no caret) | registry.npmjs.org | `sha512-uSKqkh8C…ppmplg==` | Apache-2.0 | API docs generation (`docs:storage`) | typedoc releases |
| `@testcontainers/postgresql` | **12.2.2** | exact (no caret) | registry.npmjs.org | `sha512-ePhFeUsw…jpVcSA==` | MIT | Disposable Postgres container for conformance tests | testcontainers releases |
| `@types/node` | **26.6.11** | exact (no caret) | registry.npmjs.org | `sha512-uUyQ2XLE…ROyeeQ==` | MIT | Node type definitions (matches Node ≥24) | DefinitelyTyped |
| `effect` | **3.22.6** | exact (no caret) | registry.npmjs.org | `sha512-9BPRUona…W0zfeg==` | MIT | Functional-effect utilities in test/harness code | effect releases |
| `fast-check` | **4.11.0** | exact (no caret) | registry.npmjs.org | `sha512-V4Uc238r…z4qjoA==` | MIT | Property-based testing (P1–P10 properties) | fast-check releases |
| `@midnightntwrk/wallet-sdk-abstractions` | **3.0.0** | exact (no caret) | registry.npmjs.org | `sha512-DuIfG3Ys…+pwr4A==` | Apache-2.0 | Wallet-state type/shape reference for test fixtures; test-only per the indexer-agnostic boundary | Midnight SDK — canary, watch closely |

> **Install scripts.** 5 of the 329 packages declare an install/lifecycle script — all in the
> **dev/optional** toolchain, **none in the runtime (`@electric-sql/pglite`, `postgres`,
> `typescript`, `ws`, `zod`) tree**: `esbuild@0.28.2`, `protobufjs@7.6.5`, `ssh2@1.17.0`, and the optional
> `cpu-features@0.0.10` + `fsevents@2.3.3` (darwin-only). This corrects the "zero install scripts"
> phrasing of the security-posture change's design: the lockfile flags five.
> The planned G18 `.npmrc` `ignore-scripts=true` neutralizes all of them (and any future one)
> regardless. On Linux CI the two optional ones are not installed at all.

---

## 3. Nix — flake inputs (git-pinned)

Source: `nix/midnight-env/flake.nix` (`inputs`) + `nix/midnight-env/flake.lock`. Every input is
locked to an **exact commit**. The design rule: update these **deliberately, not via
`nix flake update`**.

| Component | Pinned rev | Pinning | Source | Purpose | Update-watch |
|---|---|---|---|---|---|
| `nixpkgs` | `241313f4e8e508cb9b13278c2b0fa25b9ca27163` (locked; `flake.nix` ref `nixos-unstable`) | floating ref → locked rev | github:NixOS/nixpkgs | Base package set (postgresql_18, openssl, glibc…) | nixpkgs; G18 flake-lock gate guards the floating ref |
| `flake-utils` | `11707dc2f618dd54ca8739b309ec4fc024de578b` | ref → locked rev | github:numtide/flake-utils | `eachSystem` helper | numtide/flake-utils |
| `midnight-ledger` | `e1edad2d7019e1520d173f3e22e9991903225cef` | **exact rev in `flake.nix`** | github:midnightntwrk/midnight-ledger | Ledger flake (Ledger 8 lineage) | Midnight ledger releases |
| `midnight-wallet` | `27c5352d760c2450f04cc08651a49aaba3e4081a` | **exact rev in `flake.nix`** | github:midnightntwrk/midnight-wallet | Wallet SDK/flake | Midnight wallet releases |
| `midnight-dapp-connector-api` | `da90f631d45338d640365fb3d868e095130b4d6d` | **exact rev in `flake.nix`** | github:midnightntwrk/midnight-dapp-connector-api | dApp connector API | Midnight connector releases |
| `midnight-node-src` | `f92fc29684fc088f4591f04777a58c526f3b3828` (tag `node-1.0.1`) | **exact rev**, `flake=false` | github:midnightntwrk/midnight-node | Source-only reference for the pinned node binary (not built) | midnight-node tags |

Transitive flake inputs locked in `flake.lock` (pulled in by the Midnight inputs): `fenix`,
`zkir` (`48b80c5d…`), `nix-inclusive`, `manveru/nix-lib`, `nix-systems/default`, `rust-analyzer`
(nightly). All locked to exact revs in `flake.lock`.

---

## 4. Nix — pinned release binaries (`fetchurl` + sha256)

Source: `nix/midnight-env/flake.nix`. Pre-built upstream release tarballs, content-pinned by
`sha256` — a mismatched hash hard-fails the build.

| Component | Version | Pinning | Source URL | sha256 | Purpose | Update-watch |
|---|---|---|---|---|---|---|
| cardano-node (+ cardano-cli) | **11.0.1** | sha256 | github.com/IntersectMBO/cardano-node releases `11.0.1/cardano-node-11.0.1-linux-amd64.tar.gz` | `40e88a543564251338c4888ef79fde51d2306c18b48ac308c9eab3220e3a13f0` | Cardano node the stack syncs against | IntersectMBO/cardano-node releases |
| cardano-db-sync | **13.7.1.0** | sha256 | github.com/IntersectMBO/cardano-db-sync releases `13.7.1.0/cardano-db-sync-13.7.1.0-linux.tar.gz` | `2e35bdfe91490acafa030afa07bb9a504a6ed48d8fa5eeb0ecee65b034975b75` | Chain→Postgres indexer (db-sync) | IntersectMBO/cardano-db-sync releases |
| midnight-node | **1.0.1** | sha256 | github.com/midnightntwrk/midnight-node releases `node-1.0.1/midnight-node-1.0.1-linux-amd64.tar.gz` | `7c911f64e16436e1005832f85b5438d9cfe38857825c21297902b563534fecd9` | Midnight node binary (Ledger 8); bundles res/ chain-specs | midnightntwrk/midnight-node releases |

---

## 5. Docker images (digest-pinned)

Source: `nix/midnight-env/flake.nix` (`midnightDockerImages`) and `scripts/start-stack.sh`.
Pinned by immutable `@sha256:` **content digest**. Digest pinning gives immutability, *not* CVE
freedom — hence the scheduled Trivy scan.

| Image | Tag | Digest | Pinning | Purpose | Update-watch |
|---|---|---|---|---|---|
| `midnightntwrk/indexer-standalone` | 4.3.3 | `sha256:03afd079b00bcd229df29a24771439c5e7695c339cd89216d0763ce40731cc4b` | image digest | Standalone Midnight indexer (test infra) | G18 Trivy scan (weekly) + Midnight releases |
| `midnightntwrk/proof-server` | 8.1.0 | `sha256:801bbc0340e9e96f16735f77b523f23c7459e3359842f7c79c2c53f4e994d531` | image digest | Midnight proof server | G18 Trivy scan + Midnight releases |

The PostgreSQL image of the tests, their Testcontainers helpers, the benchmarks and the pack smoke test is pinned the
same way, once, in `test/postgres-image.ts`. The supply-chain
gate's image-pin agreement step checks it against the reviewed pin, and `test/dependencies/postgres-image.test.ts` fails
if any file names another PostgreSQL image. It is test infrastructure, not in the Trivy scan.

| Image | Tag | Digest | Pinning | Purpose | Update-watch |
|---|---|---|---|---|---|
| `postgres` (official image) | 18-alpine (PostgreSQL 18.6, Alpine 3.24.2) | `sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873` | image index digest (multi-platform) | Disposable PostgreSQL for tests, benchmarks and the pack smoke test | `docker-library/repo-info` `repos/postgres/remote/18-alpine.md`; a build at least 7 days old when bumped |

---

## 6. Nix — nixpkgs packages (from the locked nixpkgs)

Source: `nix/midnight-env/flake.nix`. Versions follow the locked `nixpkgs` rev
(`241313f4…`); pinning is transitive through that single rev + `flake.lock` narHash.

| Component | Version/Pin | Pinning | Purpose |
|---|---|---|---|
| `postgresql_18` | pkgs pin (v18) | via nixpkgs rev | The Postgres server the stack + tests run against |
| `openssl` | nixpkgs | via nixpkgs rev | TLS for midnight-node / db-sync-over-TLS |
| `glibc`, `gmp`, `ncurses`, `zlib`, `systemd` | nixpkgs | via nixpkgs rev | `autoPatchelfHook` runtime libs for the release binaries |
| `postgresql.lib` | nixpkgs | via nixpkgs rev | libpq for cardano-db-sync |
| `docker` | nixpkgs | via nixpkgs rev | Runs the indexer/proof-server images |
| `coreutils`, `gnutar`, `gzip`, `rsync`, `jq` | nixpkgs | via nixpkgs rev | Backup/restore + start/stop stack scripts |
| `autoPatchelfHook` | nixpkgs | via nixpkgs rev | Patches release-binary ELF interpreters |

---

## 7. Lean / mathlib toolchain

Source: `Formal/Lean/lean-toolchain` + `Formal/Lean/lake-manifest.json` (version 1.2.0). Formal
proofs only — not in the runtime or npm path. Every package is an **exact git rev**; mathlib is
`inputRev v4.32.0` (matches the toolchain), the rest are inherited transitive Lake deps.

| Component | Pinned rev | inputRev | Pinning | Source | Purpose |
|---|---|---|---|---|---|
| Lean toolchain | `leanprover/lean4:v4.32.0` | — | version string | elan/lean4 | The Lean 4 compiler + `lake` |
| `mathlib` | `81a5d257c8e410db227a6665ed08f64fea08e997` | `v4.32.0` | exact rev | github.com/leanprover-community/mathlib4 | Mathematics library the proofs import |
| `batteries` | `023ce7d62a0531e22a5331e20b587817a80d49ff` | `main` | exact rev | leanprover-community/batteries | Std extensions (transitive) |
| `aesop` | `a7dbf0c63b694e47f425f3dcddbc0e178bb432d3` | `master` | exact rev | leanprover-community/aesop | Proof automation (transitive) |
| `Qq` (quote4) | `38d591e778f100aec9762bb582f9c7f55f50e9dc` | `master` | exact rev | leanprover-community/quote4 | Quotation metaprogramming (transitive) |
| `proofwidgets` | `6e311e2a844da9b2cc3971187df2fe0066947b93` | `main` | exact rev | leanprover-community/ProofWidgets4 | Proof UI widgets (transitive) |
| `importGraph` | `7e9612bf0b9ee66db3cb5b9988a35afc706f5a12` | `main` | exact rev | leanprover-community/import-graph | Import-graph tooling (transitive) |
| `LeanSearchClient` | `c5d5b8fe6e5158def25cd28eb94e4141ad97c843` | `main` | exact rev | leanprover-community/LeanSearchClient | mathlib search client (transitive) |
| `plausible` | `e12c1910fe855cbfc38803cd4e55543906d5fa62` | `main` | exact rev | leanprover-community/plausible | Randomized testing (transitive) |
| `Cli` (lean4-cli) | `88679d088c9720c27ebdf2ba4dafe17341747f94` | `v4.32.0` | exact rev | leanprover/lean4-cli | CLI parsing for Lake tooling (transitive) |

---

## 8. Host / toolchain dependencies

Tools the build, test, and CI depend on that are not captured as package entries above.

| Component | Version/Pin | Where required | Purpose | Update-watch |
|---|---|---|---|---|
| Node.js | **≥24** | `package.json` `engines`; CI `setup-node@…` `node-version: "24"` | JS/TS runtime for all npm scripts | Node LTS releases |
| npm | ≥9.5 (for `--provenance`, planned) | CI | Deterministic install (`npm ci`) | ships with Node |
| Docker daemon | host | conformance CI (Testcontainers), nix stack | Runs disposable Postgres + Midnight images | Docker releases |
| `@testcontainers/postgresql` | 12.0.4 (npm, §2) | conformance tests | Disposable Postgres container | testcontainers |
| Nix (flakes) | host | `nix/midnight-env/` dev env | Reproducible dev stack | Nix releases |
| `lake` / `elan` (Lean) | with `v4.32.0` | `Formal/Lean/` | Build/check proofs | lean4 releases |
| GitHub Actions (pinned by SHA) | `actions/checkout@11d5960…` (v4), `actions/setup-node@49933ea…` (v4) | `.github/workflows/conformance.yml` | CI runner actions, SHA-pinned | Dependabot / action releases |
| `gitleaks` | CI-side (this change) | `supply-chain.yml` | Full-history secret scan | gitleaks releases |
| `trivy` | CI-side (this change) | `supply-chain.yml` | HIGH/CRITICAL CVE scan of the two image digests | trivy releases |

---

## 9. Vendored ledger WASM builds (`vendor/ledger/`)

Source: `vendor/ledger/*/upstream.json`, `vendor/ledger/*/patches/`, `vendor/ledger/Dockerfile`,
`vendor/ledger/*/SHA256SUMS` (`vendor/ledger/README.md`). The ledger the indexer runs, built from source rather than
taken from npm: the published `@midnight-ntwrk/ledger-v*` packages lack the node-store functions UmbraDB needs, which
the patches add. Each package is rebuilt by `npm run vendor:ledger` and by `.github/workflows/vendored-ledger.yml` (amd64
and arm64 runners), which fail on any file whose SHA-256 differs from `SHA256SUMS`. These are **runtime** artifacts,
outside `npm audit`'s scope: their Rust crate graphs are pinned by the patched `Cargo.lock` (crates.io checksums, git
commits).

| Component | Version/Pin | Pinning | Source | Purpose | Update-watch |
|---|---|---|---|---|---|
| ledger v8 package (`vendor/ledger/v8/pkg/`) | `ledger-8.1.2` | exact commit `36d7442172136758e33009f75ff4aa56616cff40` + patches; output SHA-256 | github.com/midnightntwrk/midnight-ledger | Ledger v8 for blocks built by v8 runtimes | midnight-ledger releases; the v8 ledger midnight-node pins |
| ledger v9-rc3 package (`vendor/ledger/v9-rc3/pkg/`) | `ledger-9.1.0.0-rc.3` | exact commit `4823b5351b17cc49e30f19760dbd30a73cf95e22` + patches; output SHA-256 | github.com/midnightntwrk/midnight-ledger | Ledger v9 as runtime 2.0 built it (`spec_version` 2,000,000–2,000,999; stagenet) | the v9 ledger midnight-node 2.0 pins (`crate-ledger-9.1.0.0-rc.3`) |
| ledger v9-rc5 package (`vendor/ledger/v9-rc5/pkg/`) | `ledger-9.1.0.0-rc.5` | exact commit `67f9f97246339539af0091c4d8c6bc5ab236a191` + patches; output SHA-256 | github.com/midnightntwrk/midnight-ledger | Ledger v9 as runtime 2.1.0 built it (`spec_version` 2,001,000–2,001,099), and that node's v8 → v9 state translation | the v9 ledger midnight-node 2.1.0-rc.4 pins (`crate-ledger-9.1.0.0-rc.5`) |
| ledger v9 package (`vendor/ledger/v9/pkg/`) | `ledger-9.1.0.1` | exact commit `a2b30128ca4b660b73a068e29b56b48ede8c9a74` + patches; output SHA-256 | github.com/midnightntwrk/midnight-ledger | Ledger v9 from runtime 2.1.100 on (`spec_version` 2,001,100–2,999,999), and the v8 → v9 state translation | midnight-ledger releases; the v9 ledger midnight-node pins (2.1.101: `midnight-ledger-v9` 1.0.1) |
| `v8-to-v9-state-translation` (in the v9 and v9-rc5 packages) | v9: rev `39cfd0531524b87e53198ce136777530c29646aa` (tag `state-translation-v8-v9-node-2.1.101`); v9-rc5: rev `da96e33d78ee9b7d3867b15c1037510d499cd909` | exact git rev in the patched `Cargo.lock` | github.com/midnightntwrk/midnight-ledger | The ledger team's v8 → v9 state translation | the revision midnight-node pins |
| ledger v8 in the v9 and v9-rc5 packages (crates.io, read by the translation) | v9: `midnight-ledger` 8.1.3, `midnight-storage` 2.0.5; v9-rc5: `midnight-ledger` 8.1.2 | exact versions and checksums in the patched `Cargo.lock` | crates.io | The v8 state the translation reads | the v8 ledger midnight-node pins |
| Build image base `rust:1.98.1-slim-bookworm` | 1.98.1 | index digest `sha256:ff521445a372125ed4f76e1453a1f8098f2d05332d1601d30db1c1f62757e730` | Docker Hub (official image) | Rust toolchain for the builds | Rust releases |
| clang 14, llvm 14, git, jq, curl (in the image) | `1:14.0.6-12`, `1:2.39.5-0+deb12u3`, `1.6-2.1+deb12u2`, `7.88.1-10+deb12u15` | exact versions from snapshot.debian.org `20260918T000000Z` | Debian bookworm | C toolchain for `blst` on wasm32; source fetch; build scripting | Debian security updates |
| `wasm-bindgen-cli` (in the image) | 0.2.108 | exact version, `cargo install --locked` | crates.io | JavaScript bindings (the version ledger-9.1.0.0-rc.5 and ledger-9.1.0.1 pin; the v8 and v9-rc3 patches move ledger-8.1.2 and ledger-9.1.0.0-rc.3 from 0.2.104, whose output varies from run to run, to it) | wasm-bindgen releases |
| binaryen `wasm-opt` (in the image) | `version_133` | release tarball SHA-256 (`x86_64` `2dc9c781…7489`, `aarch64` `89c07ea5…9bf8`) | github.com/WebAssembly/binaryen releases | Size optimization (`-Os`), as upstream's release recipe | binaryen releases |

## 10. Vendored API documentation UIs (`vendor/swagger-ui/`, `vendor/asyncapi-react/`)

Source: `scripts/vendor-web-ui.mjs`, and each directory's `upstream.json` and `SHA256SUMS`. The prebuilt browser
bundles, stylesheets and license files of two npm packages, served at `/docs` and `/docs/events` when `apiDocs` is
`"ui"`. Neither package is a dependency: `npm run vendor:web-ui` fetches only each package's own tarball (`npm pack`,
no dependencies, no scripts), refuses one whose sha512 is not the pinned integrity, and copies the listed files out of
it. `.github/workflows/supply-chain.yml` runs `npm run vendor:web-ui:check`, which vendors again into a temporary
directory and fails on any difference from the committed files. These are **runtime** artifacts shipped in the npm
package, outside `npm audit`'s scope. To update one, change its version and integrity in the script and run
`npm run vendor:web-ui`.

| Component | Version/Pin | Pinning | Source | Purpose | Update-watch |
|---|---|---|---|---|---|
| Swagger UI (`swagger-ui-bundle.js`, `swagger-ui.css`) | **5.35.0** | tarball `sha512-U06rpMtW…8yVUQ==`; files SHA-256 | registry.npmjs.org (`swagger-ui-dist`, Apache-2.0) | Interactive documentation of the HTTP routes (`/docs`) | swagger-ui releases / advisories |
| AsyncAPI React standalone (`asyncapi-standalone.js`, `asyncapi.css`) | **3.2.3** | tarball `sha512-/hnh4xIK…/QUKGw==`; files SHA-256 | registry.npmjs.org (`@asyncapi/react-component`, Apache-2.0) | Documentation of the WebSocket topics (`/docs/events`) | asyncapi-react releases / advisories |

## 10. Vendored IPIR+SP crates (`native/ipir-sp/`)

Source: `native/ipir-sp/vendor/ORIGIN.md`, `native/ipir-sp/Cargo.toml`, `native/ipir-sp/Cargo.lock`,
`native/ipir-sp/rust-toolchain.toml` (`native/ipir-sp/README.md`). The private information retrieval scheme of the Zcash
wallet services, copied as source rather than depended on: five crates of one commit with UmbraDB's numbered patches
applied (`native/ipir-sp/patches/`), checked against a fresh archive of that commit plus the patches by
`native/ipir-sp/vendor/check-copy.sh` in `.github/workflows/ipir-sp.yml`, which also runs their tests (with default
features, with every feature as upstream's workflow does, and upstream's degree-2,048 round trip) and the checks of the
patches (`native/ipir-sp/checks/`, UmbraDB's own crate, whose dependencies are all among the lock's packages). UmbraDB's
other crates there are the wallet's client (`client/`, `wasm/`) and the server's tables with their N-API add-on
(`core/`, `node/`); only the add-on brings packages of its own: the napi crates and 9 more, and the `wgpu` crates of its
GPU backend and 51 more (below). `core/` also names `libc` (0.2.186, already in the graph through upstream's crates) for
the two system calls that lower and read back a build thread's priority, and, on macOS only, `objc2` (0.6.5),
`objc2-foundation` and `objc2-metal` (0.3.2), already in the graph through `wgpu`, for its `metal` answer backend: they
add no package and no feature (their features are a subset of those `wgpu-hal` turns on), only three dependency lines
of `ipir-sp-core` in `Cargo.lock`. For its `cuda` answer backend `core/` names `cudarc` (0.17.3, already in the graph
as an optional dependency of the vendored `simplepir-kernel`), optional, with `std`, `driver`, `nvrtc` and
`dynamic-loading` and one CUDA release's bindings (`cuda-13000` or `cuda-12000`): those features bring no optional
package (`cudarc` depends on `libloading` 0.8.9 alone, also in the graph), only one dependency line of `ipir-sp-core`
in `Cargo.lock`. The add-on is built with it where `build.sh native` finds NVRTC; the driver library and NVRTC
themselves are NVIDIA's, installed on the host and loaded at run time, never built or shipped here. Nothing under
`native/` is in the npm package.
Their crates.io graph is pinned by the workspace's `Cargo.lock`: upstream's own lock at that commit less the packages of
the crate not copied, 295 crates.io packages, each with its checksum (97 of them with default features, test and
benchmark dependencies included; the rest come with optional features). Renovate is kept off the workspace, so these
pins move only with a new copy; the workflow's `advisories` job reports published advisories against the lock weekly,
without blocking (Trivy, the release `supply-chain.yml` pins).

| Component | Version/Pin | Pinning | Source | Purpose | Update-watch |
|---|---|---|---|---|---|
| `inspiring`, `reinspiring`, `ipir-native-client`, `ipir-sp`, `simplepir-kernel` (`native/ipir-sp/vendor/ipir-sp/`) | 0.1.0-rc.3, 0.1.3-rc.1, 0.1.0-rc.1, 0.1.0-rc.8, 0.1.0-rc.4 | exact commit `791b5287a26e4fe021f6f1a8fe70b7ab23849787`, plus the patches of `native/ipir-sp/patches/`; the copy compared file by file in CI | github.com/valargroup/ipir-sp (also on crates.io at these versions) | The IPIR+SP scheme: ring packing, the server's answer, the wallet's request and decoding | `valargroup/ipir-sp` commits; the crates' crates.io releases |
| YPIR's bit-packing helpers, in `ipir-native-client/src/bits.rs` | YPIR `a73e550a` (the file compared) | part of the copied commit | github.com/menonsamir/ypir, MIT, "Copyright (c) 2024, Samir Menon" (`native/ipir-sp/vendor/LICENSE-YPIR-MIT`; upstream does not name it) | Packs the wire formats' coefficients into bytes | with a new copy of upstream |
| `valar-spiral-rs` | 0.5.3-rc.1 | exact (`=`) in the workspace manifest, checksum in `Cargo.lock` | crates.io | The lattice arithmetic (NTT, polynomials, sampling) the crates build on: Valar's fork of `spiral-rs` | upstream's pin |
| The crates.io graph of the five crates | 295 packages | exact versions and checksums in `Cargo.lock` | crates.io | Their dependencies (`rayon`, `rand`, `sha2`, `serde`, …) | with a new copy of upstream |
| Rust toolchain | 1.92.0 | `native/ipir-sp/rust-toolchain.toml` (upstream pins 1.89.0) | rustup | Builds and tests the workspace | Rust releases |
| The wallet's WebAssembly, `native/ipir-sp/wasm/ipir-sp-client.wasm` (committed) | its SHA-256 in `ipir-sp-client.wasm.sha256` and in `src/private-sync/ipir-sp/client/wasm-digest.ts` | built by `native/ipir-sp/build.sh wasm` from `native/ipir-sp/wasm/` and `native/ipir-sp/client/`, the vendored `ipir-native-client`, `reinspiring` and `inspiring`, and the crates.io packages below, with `Cargo.lock`, the toolchain above, the profile `wasm` and the remapped paths fixing its bytes; the job `wasm` of `ipir-sp.yml` rebuilds it from nothing and compares (`build.sh --check`) | this repository | The wallet's IPIR+SP client on the Web (`docs/private-sync/ipir-sp/wasm-client.md`); the TypeScript layer refuses other bytes | with a change to the client or the crates it links |
| `napi`, `napi-sys`, `napi-derive`, `napi-derive-backend`, `napi-build` | 3.16.1, 3.4.1, 3.7.0, 7.0.0, 2.6.0 | `napi`, `napi-derive` and `napi-build` exact (`=`) in `native/ipir-sp/node/Cargo.toml`; every version and checksum in `Cargo.lock` | crates.io (napi-rs) | The server's N-API add-on (`native/ipir-sp/node/`), built on the host by `npm run build:native`, never shipped | napi-rs releases |
| The add-on's other new crates.io packages | 9 packages | exact versions and checksums in `Cargo.lock` | crates.io | What the napi crates build on (`ctor`, `libloading`, `futures`, `syn` 3, …) | with the napi crates |
| `wgpu`, `wgpu-core`, `wgpu-hal`, `wgpu-types`, `naga` | 30.0.2, 30.0.2, 30.0.2, 30.0.2, 30.0.0 | `wgpu` exact (`=`) in `native/ipir-sp/core/Cargo.toml`, without its default features (only Metal, Vulkan and the WGSL front end); `naga` exact, a dev-dependency (the kernels' check); every version and checksum in `Cargo.lock` | crates.io (gfx-rs) | The add-on's GPU backend (`native/ipir-sp/core/src/gpu/`, the Cargo feature `wgpu`, on by default in the add-on): its WGSL kernels on Metal and Vulkan, for its answers and its column blocks' compile | wgpu releases |
| The GPU backend's other new crates.io packages | 51 packages | exact versions and checksums in `Cargo.lock` | crates.io | What `wgpu` builds on, for every target the lock covers (`ash` for Vulkan, `objc2-metal` for Metal, `gpu-allocator`, `windows` and others never built on macOS or Linux) | with `wgpu` |
| `objc2`, `objc2-foundation`, `objc2-metal` | 0.6.5, 0.3.2, 0.3.2 | exact (`=`) in `native/ipir-sp/core/Cargo.toml`, macOS-only optional dependencies (`objc2` with its default `std`; `objc2-foundation` without default features, with `std`, `NSError`, `NSRange`, `NSString`; `objc2-metal` without default features, with `std` and the twelve `MTL…` modules the backend calls; all among the features `wgpu-hal` turns on); versions and checksums in `Cargo.lock` | crates.io (madsmtm/objc2) | The native `metal` answer backend (`native/ipir-sp/core/src/metal/`, the Cargo feature `metal`, on by default, built on macOS only): Metal called directly, for its answers and its column blocks' compile. Already among the GPU backend's packages: no package added | with `wgpu` |
| `cudarc` | 0.17.3 | exact (`=`) in `native/ipir-sp/core/Cargo.toml`, an optional dependency without default features, with `std`, `driver`, `nvrtc`, `dynamic-loading`, and `cuda-13000` or `cuda-12000` (the Cargo features `cuda-13` and `cuda-12` of `ipir-sp-core` and the add-on, which exclude each other); version and checksum in `Cargo.lock` | crates.io (coreylowman/cudarc), MIT OR Apache-2.0 | The native `cuda` answer backend (`native/ipir-sp/core/src/cuda/`): the CUDA driver API and NVRTC, both loaded at run time. Already in the graph through the vendored `simplepir-kernel` (whose own `cuda` feature the add-on leaves off): no package added | with `simplepir-kernel` |

The WebAssembly links 39 crates of the 44 its build resolves (`cargo tree -p ipir-sp-wasm --target
wasm32-unknown-unknown -e normal`; the other five, `proc-macro2`, `quote`, `syn`, `thiserror-impl` and
`unicode-ident`, run at build time only). Apart from UmbraDB's two crates (Apache-2.0) and the three vendored ones
(`MIT OR Apache-2.0`; `ipir-native-client` with YPIR's MIT code in `src/bits.rs`), they are 34 crates.io packages:
28 under `MIT OR Apache-2.0` (or the same two in the other order), `generic-array` and `zmij` under MIT, `subtle` under
BSD-3-Clause, `bytemuck` under `Zlib OR Apache-2.0 OR MIT`, `zerocopy` under `BSD-2-Clause OR Apache-2.0 OR MIT` and
`memchr` under `Unlicense OR MIT`. A wallet that ships the file ships their code, so it carries their notices: the MIT
and BSD-3-Clause texts with each package's copyright line, and for the others the licence it takes them under.

## License summary

- **UmbraDB:** Apache-2.0.
- **npm direct deps:** Apache-2.0 (`typescript`, `typedoc`, `wallet-sdk-abstractions`),
  MIT (`zod`, `vitest`, `tsx`, `@testcontainers/postgresql`, `@types/node`, `effect`,
  `fast-check`), Unlicense (`postgres`).
- **Full npm graph (307 pkgs) license spread:** MIT 224 · ISC 23 · Apache-2.0 22 · BSD-3-Clause 13 ·
  MPL-2.0 12 · BlueOak-1.0.0 5 · BSD-2-Clause 1 · 0BSD 1 · Unlicense 2 · Python-2.0 1 ·
  unspecified 3. All permissive; no copyleft beyond weak/file-scoped MPL-2.0. (Counts from
  `package-lock.json`.)
- **Pinned binaries / images:** Cardano components Apache-2.0 (IntersectMBO); Midnight components
  Apache-2.0 (midnightntwrk). Lean/mathlib: Apache-2.0.
- **Vendored ledger builds:** `midnight-ledger` and the translation crate Apache-2.0 (midnightntwrk); the patches
  are UmbraDB's (Apache-2.0); their crate dependencies are listed in each patched `Cargo.lock`.
- **The wallet's WebAssembly (`native/ipir-sp/wasm/ipir-sp-client.wasm`):** the licences of the crates it links (§10),
  whose notices go with the file when a wallet ships it; not in the npm package.
- **Vendored IPIR+SP crates:** `MIT OR Apache-2.0` (each crate's `license`; texts in `native/ipir-sp/vendor/`), and
  in one file of `ipir-native-client` (`src/bits.rs`) code of YPIR, MIT, Copyright (c) 2024, Samir Menon
  (`native/ipir-sp/vendor/LICENSE-YPIR-MIT`, named in `NOTICE`). Their 295 crates.io packages: all permissive, most
  `MIT OR Apache-2.0` (166), then MIT (39), Unicode-3.0 (18), and Apache-2.0, BSD, ISC, Zlib, BSL-1.0 and Unlicense
  alternatives (as each crate's `license` reads in `cargo metadata --all-features`). Two offer LGPL-2.1-or-later only
  as one choice beside MIT and Apache-2.0.
- **The IPIR+SP add-on's crates** (`native/ipir-sp/node/`, built on the host, never shipped): the five napi crates
  MIT; the 9 packages they bring MIT (`convert_case`), ISC (`libloading`) or `MIT OR Apache-2.0` (the other seven).
  The GPU backend's 56 new packages (the five `wgpu` and `naga` crates and 51 more) and the seven `wasm-bindgen`,
  `js-sys` and `web-sys` packages `wgpu` moved to newer versions (wasm32 only: none is built here), 63 in all:
  `MIT OR Apache-2.0` or the same with Zlib as a third choice (53), MIT only (7: `block2`, `cfg_aliases`,
  `libm`, `objc2`, `objc2-encode`, `objc2-foundation`, `ordered-float`), Apache-2.0 only (`codespan-reporting`,
  `spirv`), Zlib only (`foldhash` 0.2).
