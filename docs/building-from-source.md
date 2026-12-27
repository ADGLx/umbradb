# Building from source

The [README](../README.md)'s quick start installs the package attached to a
[GitHub release](https://github.com/midnightntwrk/umbradb/releases). This page builds that package yourself, or runs
UmbraDB straight from a clone. Both need Node.js 24 or later and git.

## Build the package and install it

```sh
git clone https://github.com/midnightntwrk/umbradb
cd umbradb                                             # the code of the branch you clone
npm ci && npm run build && npm pack                    # writes umbradb-0.20.0.tgz
cd .. && mkdir my-indexer && cd my-indexer
npm init -y && npm pkg set type=module
npm install ../umbradb/umbradb-0.20.0.tgz
```

The tarball holds what a release's tarball holds: `npm pack` follows `package.json`'s `files`. From here the README's
quick start goes on as written: `umbradb.config.ts`, then `npx umbradb config check umbradb.config.ts` and
`npx umbradb run`.

The commands build the code you cloned, which can be ahead of the last release. To build a release, check out its tag
after `cd umbradb` (`git checkout -q v0.20.0` for the last one); its tarball's SHA-256
(`shasum -a 256 umbradb-0.20.0.tgz`) can then be compared with the one the release lists. A different npm or Node.js
version may give a different tarball from the same sources.

## Run from a clone

Without packing anything: build once, then run the command from `dist/`.

```sh
git clone https://github.com/midnightntwrk/umbradb
cd umbradb                                             # the code of the branch you clone
npm ci && npm run build
node dist/cli/main.js config check umbradb.config.ts
node dist/cli/main.js run                                # reads ./umbradb.config.ts; Ctrl-C stops it
```

A configuration file inside the clone can `import … from "umbradb"`: Node.js resolves the package's own name through
its `exports`. `npx umbradb` does not work here, because the package's own command is not in its own
`node_modules/.bin`; write `node dist/cli/main.js` instead.
[`examples/stats-module/run.sh`](../examples/stats-module/run.sh) runs the example this way.

After pulling new commits, run `npm ci && npm run build` again.

`npm ci` in a clone reports moderate advisories in development tooling only (the test
containers' archive dependencies, typedoc), for which no compatible fixed version exists yet. The package's own
dependencies have none: `npm audit --omit=dev` reports 0, and CI blocks on it at `high`.

## Build commands

```sh
npm ci
npm run build             # dist/ and the umbradb command
npm run build:native      # the IPIR+SP add-on, for the private sync (below)
npm run build:browser     # dist-browser/: the browser page
npm run web               # builds the page and serves it on 127.0.0.1:8090
npm run typecheck         # the sources, the tests and examples/stats-module
```

## The IPIR+SP add-on

The private sync's server answers IPIR+SP requests in native code: an N-API add-on built from
`native/ipir-sp/node/`. It is optional and built on the machine that runs it; the npm package does not ship it, and
UmbraDB installs, builds and runs without it. A module that needs it refuses to start, with an error that names the
command below.

Building it needs Rust's `rustup` (it installs the toolchain `native/ipir-sp/rust-toolchain.toml` pins on first use)
and a C linker (Xcode's command-line tools on macOS, `build-essential` on Debian and Ubuntu). From the clone:

```sh
npm run build:native                          # writes native/ipir-sp/node/ipir-sp-server.node, git-ignored
npm run build:native -- --no-default-features # upstream's block compile instead of the faster one, and no GPU backend
npm run build:native -- --no-default-features --features fast-block-compile   # the faster compile, no GPU backend
```

The default build has the GPU answer backend (`wgpu`, the operator guide's "Answer backends"). It needs nothing more
to build, on macOS or Linux: the GPU's driver is loaded when the add-on starts. To use a GPU, macOS needs nothing more
(Metal); Linux needs the Vulkan loader (`libvulkan1` on Debian and Ubuntu) and the driver's Vulkan part (NVIDIA's
driver, or Mesa's `mesa-vulkan-drivers` for AMD and Intel). Without them the add-on answers on the CPU and says why.
On Linux, where the loader finds NVIDIA's NVRTC (`libnvrtc.so.13` or `.12`), `npm run build:native` also builds the
native `cuda` backend, with the bindings of that CUDA release, and says so; the operator guide's "What an NVIDIA host
needs" has the rest.

The first build compiles the whole crate graph in release (a few minutes); later ones only what changed. Build it
again after pulling commits that change `native/ipir-sp/`: an add-on of another version is refused when it is loaded.
`native/ipir-sp/README.md` has the Rust tests.

## Tests

```sh
npm test                    # vitest
npm run test:conformance    # the required gate: every suite with coverage floors, and every required test run
```

The PostgreSQL suites run PostgreSQL 18 in Docker (Testcontainers); the browser suites drive the machine's Chrome
headless (`UMBRADB_CHROME` names another).

Recorded tapes: [releases](https://github.com/midnight-experiments/umbradb-tapes/releases) ·
[v0.10.0-rc.1](https://github.com/midnight-experiments/umbradb-tapes/releases/tag/v0.10.0-rc.1) ·
[v0.10.0-tapes-2026-11-09](https://github.com/midnight-experiments/umbradb-tapes/releases/tag/v0.10.0-tapes-2026-11-09) (the runtime 2.1 delayed upgrades).
Download the tape assets into a directory and set `UMBRADB_TAPES` to it. Rename or symlink the release asset
`devnet-0-235-v8-v9.tape.jsonl` to `devnet-v8-v9-0-235.tape.jsonl`, the name in `test/tape/real/manifest.json`; the
bytes are identical. A test checks each tape's size and SHA-256, and is skipped with a named reason when the tape is
absent.
