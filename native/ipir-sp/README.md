# IPIR+SP

This folder is a Cargo workspace for IPIR+SP, the private information retrieval scheme of the Zcash wallet services
(`valargroup/ipir-sp`). It is UmbraDB's first native code. It holds the five upstream crates, copied into
`vendor/ipir-sp/` with the local patches of `patches/` applied; `checks/`, the tests of those patches; the wallet's
client, `client/`, with its WebAssembly, `wasm/`; and the server's tables, `core/`, with their N-API add-on, `node/`.
`vendor/ORIGIN.md` gives the commit, the licences, what was left out and how to check the copy, and
`patches/README.md` what each patch changes and why.

| Path | What it is |
|---|---|
| `Cargo.toml` | The workspace: the five vendored crates and UmbraDB's crates as members, upstream's `spiral-rs` pin and release profile, the WebAssembly's profile |
| `Cargo.lock` | Upstream's lock at the copied commit, less the packages of the crate not copied (`vendor/ORIGIN.md`), plus UmbraDB's crates and the add-on's napi and `wgpu` crates with what they bring (the `metal` backend's bindings, `objc2-metal` and two more, are among them; the `cuda` backend's `cudarc` was there already, through the vendored `simplepir-kernel`) |
| `rust-toolchain.toml` | Rust 1.92.0, with clippy, rustfmt and the `wasm32-unknown-unknown` target |
| `vendor/ORIGIN.md`, `vendor/LICENSE-MIT`, `vendor/LICENSE-APACHE`, `vendor/LICENSE-YPIR-MIT` | Where the copy comes from, and its licence texts (the last for the code of YPIR in `ipir-native-client/src/bits.rs`) |
| `vendor/check-copy.sh` | Compares the copy with a fresh archive of the upstream commit plus the patches |
| `vendor/check-sources.sh` | Checks that every package of `Cargo.lock` is a crate of the workspace or comes from crates.io with a checksum, with no `[patch]`, `[replace]` or Cargo configuration in the way |
| `vendor/ipir-sp/` | `inspiring`, `reinspiring`, `ipir-native-client`, `ipir-sp`, `simplepir-kernel`, patched |
| `patches/` | The numbered patches, their list (`README.md`) and `apply.sh`, which builds `vendor/ipir-sp/` from upstream |
| `checks/` | `ipir-sp-checks`, UmbraDB's crate of the patches' checks, with the values they compare with (`checks/README.md`) |
| `client/` | `ipir-sp-client`, the wallet's half: the profile `ipir-sp-1`, a table's setup, a request for a row and the decoding of its answer; no server code. Its feature `seeded-requests` (off by default, on in its own tests and example) adds the entries that take a request's randomness from the caller. Its tests answer its requests with upstream's server and read back the vectors of `test/private-sync/vectors/ipir-sp-client/` (its example `write_vectors` writes them) |
| `wasm/` | `ipir-sp-wasm`, `client` behind a C ABI for `wasm32-unknown-unknown`, and its build: `ipir-sp-client.wasm` with `ipir-sp-client.wasm.sha256`, both committed (`docs/private-sync/ipir-sp/wasm-client.md`), and `rustc-wrapper.sh`, which gives its crates a `-C metadata` that is the same on every host. Its test `graph` holds that the client's crates are built with no feature and no server crate is linked |
| `core/` | `ipir-sp-core`, the server's half: a table allocated for a capacity of column blocks, of which the blocks holding records are compiled, answered and published; cells written in place, one block compiled alone or added, blocks compiled aside then served together at one moment, a call of requests answered (with the blocks served when it was made) by one of its answer backends: the CPU's (`src/cpu.rs`: every request of a call in one pass over the table, a tile of it kept in the CPU's cache while each request is multiplied by it, the NVIDIA benchmark's Rayon fetch, and the calls of different callers that wait while the table answers share the next pass, `src/together.rs`; patches 0008 and 0009 expose the compiled matrix it reads; `tests/cpu_one_pass.rs` checks it against upstream's answer, one request after another), an NVIDIA card's through CUDA called directly (`src/cuda/`: the NVIDIA benchmark's CUDA fetch kernels, `cuda_fetch.cu`, compiled by NVRTC at the probe, behind the Cargo feature `cuda-13` or `cuda-12`), an Apple GPU's through Metal called directly (`src/metal/`: the benchmark's Metal fetch kernels, `shaders/fetch.metal`, compiled by the device at the probe, behind the Cargo feature `metal`, built on macOS only), or a GPU's through `wgpu` (`src/gpu/`: the WGSL kernels, the device and a table's buffers on it, behind the Cargo feature `wgpu`), probed at a process's start and picked by a setting, an ordered list of `cuda`, `metal`, `wgpu` and `cpu` (`src/probe.rs`; a known name a build lacks, `cuda` without its feature or `metal` off macOS, is reported not built). Its tests compare every step with upstream's server and every backend with the CPU's bytes; its example `write_vectors` writes `test/private-sync/vectors/ipir-sp/`. Its `pools` are the two pools of threads the work runs on: rayon's global pool for answers and a block's compile, and a build pool of a quarter of the cores whose threads run at a lower priority for full builds. `src/device/` is what every device backend shares, behind no feature: an answer backend on a device over the operations the device supplies (a trait `cuda`, `metal` and `wgpu` implement), with the bookkeeping (which block the device holds at each index, a step's copy after the calls made against the blocks it replaces, the CPU's answer for a call the device does not hold or whose scratch does not fit the memory budget, the budget, the copy thread, the faults tests inject) and one probe for every device backend; how a native backend lays a call out on its device (`call.rs`: the benchmark's planner and request layout, shared by `metal` and `cuda`; `tests/device_call.rs` checks it on the host against the CPU's first pass and packing product); and the host side of a block's compile on a GPU: the constant tables of a table shape over three 30-bit primes and the CPU's output of each stage of a block's compile, taken from the NVIDIA benchmark (patch 0006 exposes what they read); `tests/device_prep.rs` checks them against the benchmark's recorded values (`tests/data/benchmark-block-build.json`); and where a device backend may compile a block (`compile.rs`, four defaulted methods of the device trait): the table asks it for each block compiled alone or prepared aside, on a thread of its own and never a rayon worker, the device reads the block's masks and compiled matrix back (patch 0007 makes the block's state on the host from them) and keeps the block on the device, where the step that serves it is put in place with no copy from the host; a compile that fails or has no room in the memory budget is the CPU's, with a warning, and the probe compiles its table's block on the device and leaves every block to the CPU when it differs from the CPU's (`tests/device_compile.rs`, with a stand-in device that compiles with the CPU's code, `tests/stand_in/`). `metal` compiles blocks (`src/metal/build.rs`: the NVIDIA benchmark's Metal block build, `shaders/build.metal` and `build32.metal`, compiled by the device at the probe; each compile on a queue of the builds apart from the answers', its block installed into the table by a copy on the device). The `cuda` backend compiles blocks on the card (`src/cuda/build.rs`: the NVIDIA benchmark's CUDA block build, `cuda_build.cu`, compiled by NVRTC at the probe; each compile on a stream of its own, its buffers allocated for it alone, the block put in place from the card by the fetch's layout kernels). `wgpu` compiles them where its device has the build's workgroups (1,024 invocations, 32 KB of workgroup memory: asked for where the adapter offers them) (`src/gpu/build.rs`: the benchmark's WebGPU block build, its WGSL made for each table shape by `src/gpu/build_kernels.rs` as the benchmark's `gpu/block-build.ts` makes it, `tests/kernels.rs` checking the text against the benchmark's own, `tests/data/benchmark-build-kernels.json`; each compile one submission on the device's one queue, its block installed by the copy's own kernels reading the block's buffers on the device). A table's build on a backend that compiles is compiled there too (`src/table.rs`, `compile_build`): the table is placed first, its blocks are compiled four at once (`device::BUILD_COMPILES_AT_ONCE`), or one at a time for a build on the build pool (`device::BUILD_POOL_COMPILES_AT_ONCE`), each asked from a thread of the build's own while the build's thread waits, and each installed as it comes; a block the device does not compile is the CPU's, on the build's pool, and `Table::build_warnings` says why. A block compiled on the CPU after a small change does not compute all its hints again (`src/hints.rs`): a table keeps the exact hints of one block, with the cells they are of, and the next compile of that block on the CPU changes only the hints of the columns whose cells changed (a column with more than `HINT_CROSSOVER` changed cells is computed whole); the packing is still compiled whole from the hints. The hints of a block compiled and not served yet wait with that block and replace the kept ones in the step that serves it, so a block dropped, discarded or refused changes nothing; a block compiled on a device, or served without hints, drops the kept hints of its position. Nothing of it leaves the process or reaches an answer: `Table::keep_hints(false)`, or `UMBRADB_IPIR_SP_HINTS=off` in the environment, compiles every block from its cells alone as before, and `Table::hints_info` says what is kept (32 MiB a table at most, and one block's more while a compile is not served yet) and what the compiles did. `tests/hints.rs` checks every case against upstream's server |
| `node/` | `ipir-sp-node`, the N-API add-on over `core`, built for the host into `node/ipir-sp-server.node` (git-ignored, not in the npm package); its TypeScript layer is `src/private-sync/ipir-sp/` (`docs/private-sync/ipir-sp/request-and-answer.md`; what a caller may rely on: `docs/private-sync/ipir-sp/server-addon.md`) |
| `build.sh` | `native` builds the add-on and places it; `wasm` builds the WebAssembly reproducibly and writes the two files and the layer's `wasm-digest.ts`; `--check` builds it again from nothing and compares all three |

Nothing here is in the npm package (`package.json`'s `files` names no path under `native/`). The TypeScript that uses
it is under `src/private-sync/ipir-sp/`: the client's layer (`client/`), which loads the committed WebAssembly, and the
server's, which loads the add-on when asked (`load()`) and throws an error naming `npm run build:native` when it is not
built. Nothing else in UmbraDB uses them yet.

## Building and testing

Requirements: `rustup` (it installs the pinned toolchain on first use), and `python3` (the unit tests of
`reinspiring` run its Python reference oracle). From this folder:

```sh
cargo build --locked --release
cargo test --locked --release -p inspiring -p reinspiring -p ipir-native-client -p ipir-sp -p simplepir-kernel
cargo test --locked --release -p inspiring -p reinspiring -p ipir-native-client -p ipir-sp -p simplepir-kernel \
  --all-features
cargo test --locked --release -p reinspiring --test native_flow native_paper_degree_roundtrip -- --ignored
cargo test --locked --release -p reinspiring -p ipir-native-client -p ipir-sp --features reinspiring/fast-block-compile
cargo test --locked --release -p ipir-sp --features native-reinspiring
cargo test --locked --release -p ipir-sp --features native-reinspiring,fast-block-compile
cargo test --locked --release -p ipir-sp-checks
cargo test --locked --release -p ipir-sp-checks --no-default-features
cargo test --locked --release -p ipir-sp-client -p ipir-sp-wasm
cargo test --locked --release -p ipir-sp-core
cargo test --locked --release -p ipir-sp-core --no-default-features
cargo test --locked --release -p ipir-sp-core --no-default-features --features wgpu
cargo test --locked --release -p ipir-sp-core --no-default-features --features metal
cargo test --locked --release -p ipir-sp-core --features cuda-13      # on an NVIDIA host (or cuda-12: below)
UMBRADB_IPIR_SP_LARGE=1 cargo test --locked --release -p ipir-sp-core --test backends
UMBRADB_IPIR_SP_LARGE=1 cargo test --locked --release -p ipir-sp-core --test device_prep
./build.sh native
./build.sh --check
vendor/check-copy.sh https://github.com/valargroup/ipir-sp.git
vendor/check-sources.sh https://github.com/valargroup/ipir-sp.git
```

Use `--release`: the tests of the cryptographic code are slow in a debug build. `--locked` keeps `Cargo.lock` as
committed. The second command is upstream's own (with every feature): only with `ipir-sp`'s feature `native-reinspiring`
are the tests of the native server and client, and upstream's recorded wire vectors of the native client, compiled; the
first keeps the one test that exists only without `cuda`. The third is the degree-2,048 round trip upstream's workflow
runs by name. The CUDA tests need an NVIDIA GPU and stay `#[ignore]`d. Upstream's Python suites are kept and not run
(`vendor/ORIGIN.md`). The build output goes to `target/`, which git ignores. Patch 0002's feature `fast-block-compile`
(the faster block compile, `patches/README.md`) is off in the vendored crates, so the first command tests upstream's
code and the fourth the same crates with the feature (the second, with every feature, has it on too). `ipir-sp`'s native
server (its module `native`, where patches 0003 to 0005 change it, with their own tests) compiles only with its feature
`native-reinspiring`, so the fifth and sixth commands test it, without and with the faster block compile. Cargo turns a
feature on for every crate of one command, so the commands stay apart:

- The checks turn on `ipir-sp`'s feature `native-reinspiring`, which would otherwise change which of upstream's tests
  run, and `fast-block-compile` by default; `--no-default-features` runs them on upstream's compile. Their full-size
  tables are left out by default; `checks/run-all.sh` runs everything.
- The client's crates get a command of their own, so that no feature another crate turns on reaches the client's build;
  the WebAssembly is built alone by `build.sh`. After a change to the client, `./build.sh wasm` writes the WebAssembly
  and its digests again, and the client's example `write_vectors` its vectors (`cargo run --locked --release -p
  ipir-sp-client --example write_vectors`).
- `core` and the add-on turn `fast-block-compile` on by default (the server handles no wallet's secret), and the GPU
  backends `metal` (built on macOS only: elsewhere the feature builds nothing) and `wgpu`; `--no-default-features`
  builds upstream's compile without the GPU backends, and `core`'s tests pass with each feature on and off. The native
  `cuda` backend is not a default: `cuda-13` or `cuda-12` builds it with the bindings of that CUDA release, which must
  be the release of the NVRTC library the host loads (`libnvrtc.so.13` or `.12`). The two do not build together (each
  defines `cudarc`'s bindings), so `--all-features` is not for `core` or the add-on. `cudarc` loads the driver library
  and NVRTC at run time: the feature builds anywhere (on macOS too, where its probe fails), and runs only on an NVIDIA
  host. `./build.sh native` (`npm run build:native` from the repository's folder) builds the add-on and places it,
  adding `cuda-13` or `cuda-12` on Linux after the NVRTC it finds (`UMBRADB_IPIR_SP_CUDA_FEATURE=cuda-13|cuda-12|none`
  chooses outright); arguments after `native` go to `cargo build` (`./build.sh native --no-default-features --features
  fast-block-compile`: no GPU backend). After a change to `core`, its example `write_vectors` writes the
  server's vectors again (`cargo run --locked --release -p ipir-sp-core --example write_vectors`).
- The GPU backends' tests (`core/tests/cuda.rs`, `cuda_lost.rs`, `metal.rs`, `metal_build.rs`, `metal_lost.rs`,
  `gpu.rs`, `gpu_build.rs`, `gpu_build_limits.rs`, `gpu_lost.rs`, and every backend in `core/tests/backends.rs`) run on
  the machine's GPU, which the shared machine's heavy lock covers; on a host without a GPU (or without the backend:
  `metal` off macOS, `cuda` without its feature or an NVIDIA card) they are skipped with the probe's reason and the
  CPU's are run. `UMBRADB_IPIR_SP_GPU_REQUIRED=1` makes each of them fail there instead, in Rust and in the TypeScript
  tests, for every device backend the build has (`cuda` with its feature, `metal` on macOS, `wgpu`; the helpers take a
  backend's name: `required`, `device_or_skip`), and `UMBRADB_IPIR_SP_ALLOW_SOFTWARE_GPU=1` lets their probes pick a
  software adapter (Mesa's lavapipe, llvmpipe; `wgpu` only). The add-on's TypeScript tests of one device's own paths
  (`backends.test.ts`, `lost.test.ts`) run on the first device backend tested: `cuda` on an NVIDIA host with it built,
  `metal` on a Mac, `wgpu` with `UMBRADB_IPIR_SP_BACKENDS=wgpu`. `core/tests/kernels.rs` parses and validates every WGSL
  kernel without a device; the Metal and CUDA kernels are compiled at the probe only (the unit tests of `src/metal/` and
  `src/cuda/` check that their text is the benchmark's file). On a host whose NVRTC is newer than the driver's CUDA
  release, the `cuda` probe fails (`CUDA_ERROR_UNSUPPORTED_PTX_VERSION`) until an NVRTC of the driver's release is first
  in `LD_LIBRARY_PATH` (`docs/operator-guide.md`, "Answer backends"). The large shapes of `core/tests/backends.rs` run
  behind `UMBRADB_IPIR_SP_LARGE=1` (1.2 GB of cells at the largest).
- `core/tests/device_compile.rs` needs no GPU: a stand-in device (`core/tests/stand_in/`) compiles blocks with the CPU's
  code, hands the parts back as a device does and answers from what it holds; a table on it follows a run of changes
  beside a table on the CPU (`core/tests/followed/`), equal at every step (blocks, masks, stored states, answers,
  answers at earlier heights), with the threads, the memory budget, the failures of a compile on a device and the
  probe's check of one, and a table's build on the device (at a start, and as a table that gains rows is built again).
  `core/tests/metal_build.rs` and `gpu_build.rs` run the same on `metal` and `wgpu` (GPU tests, as above; on `cuda` the
  same run is a test of `device_compile.rs`, where the card passes its probe), and check their blocks against the NVIDIA
  benchmark's digests (`core/tests/data/benchmark-block-build.json`; the blocks of 4,096 rows and more behind
  `UMBRADB_IPIR_SP_LARGE=1`); `gpu_build_limits.rs`, a process of its own, opens the device without the build's
  workgroups. `core/tests/metal_measure.rs` and `gpu_measure.rs` hold the measurements of a block's update on the GPU,
  sharing `core/tests/measure/`, ignored by default (`-- --ignored --nocapture --test-threads 1`, on an idle machine);
  `core/tests/device_build_measure.rs` those of a whole table's build on `metal` or `cuda`
  (`UMBRADB_IPIR_SP_MEASURE=metal|cuda`): compiles at once, where the time goes, a call to another table meanwhile.
- `core/tests/cuda_compile.rs` (with `cuda-13` or `cuda-12`, on an NVIDIA card): blocks built on the card against the
  benchmark's digests of every output word (`core/tests/data/benchmark-block-build.json`; 2,048 rows by default, every
  shape to 32,768 rows behind `UMBRADB_IPIR_SP_LARGE=1`), calls answered on the card while their table's block
  compiles there, a compile the card does not make (a fault, no room in the budget) left to the CPU with a warning, a
  table's build on the card, and the card's memory back where it was once the tables are released.
- `core/tests/device_prep.rs` needs no GPU: the host side of a block's compile on a GPU against the NVIDIA benchmark's
  recorded tables, digests and stage outputs, at 2,048 rows by default and up to 32,768 behind
  `UMBRADB_IPIR_SP_LARGE=1`. The values, with where each comes from, are `core/tests/data/benchmark-block-build.json`.

The workflow `.github/workflows/ipir-sp.yml` runs the copy check, the sources check, upstream's tests in both builds,
the native server's tests in both builds, the checks in both builds, the client's tests, `build.sh --check`, the
client's TypeScript tests, `core`'s tests with each feature on and off, and the add-on's build with and without the GPU
backend, each with its TypeScript tests (on Linux runners without a GPU: there `metal` is not built, the probe of
`wgpu` fails, the CPU answers, and the GPU's tests are skipped with that reason); in a job of its own, the GPU's tests
on a software Vulkan adapter (Mesa's lavapipe) with both variables above set, so that the kernels and the GPU's failure
paths run in the gate; in another, `core` and the add-on built and linted with `cuda-13` and with `cuda-12`, and
`core`'s tests with `cuda-13` (no NVIDIA card or driver there: `cuda`'s probe fails, its tests on a card are skipped,
its unit tests run); and on macOS on Apple silicon, `core`'s tests and the add-on's with `metal`, the GPU required
nowhere (the job prints the probe's report: where the runner's GPU does not pass it, the GPU's tests are skipped). It
runs on every change under this folder or the TypeScript that uses it, and reports published advisories against
`Cargo.lock` (weekly too, without blocking). What it does not run (an NVIDIA card, column blocks compiled on a real
GPU, the measurements) is listed, with the commands, in `docs/operator-guide.md`, "What the workflow checks".

## Changing the vendored crates

The copied files are never edited by hand: they change only through a numbered patch in `patches/`, which
`patches/apply.sh` applies to a fresh archive of upstream (`patches/README.md`). `vendor/check-copy.sh` fails on any
other change, and on a patch file that no longer matches the copy. The vendored crates keep upstream's formatting and
their own warnings.
